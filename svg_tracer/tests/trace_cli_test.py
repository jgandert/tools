"""CLI planning checks and opt-in end-to-end Podman checks."""

import argparse
import importlib.util
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zlib


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("trace_cli", ROOT / "trace.py")
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


def png(path, transparent=False):
    width, height = 80, 60
    background = (255, 255, 255, 0 if transparent else 255)
    rows = b"".join(b"\0" + b"".join(bytes((20, 60, 200, 255) if 10 < x < 60 and 10 < y < 50 else background) for x in range(width)) for y in range(height))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def cmyk_tiff(path, bits, extra_sample):
    """Write a rotated white CMYK strip with a fifth sample of 64 or 255."""
    width, height = 40, 20
    scale = ((1 << bits) - 1) // 255
    pack_pixel = struct.Struct("<5B" if bits == 8 else "<5H").pack
    row = b"".join(pack_pixel(0, 0, 0, 0, alpha * scale) * (width // 2) for alpha in (64, 255))
    strip = row * height
    depths = struct.pack("<5H", *([bits] * 5))
    strip_offset = 8 + len(depths)
    tags = [
        (256, 4, 1, width), (257, 4, 1, height), (258, 3, 5, 8), (259, 3, 1, 1),
        (262, 3, 1, 5), (273, 4, 1, strip_offset), (274, 3, 1, 6), (277, 3, 1, 5),
        (278, 4, 1, height), (279, 4, 1, len(strip)), (284, 3, 1, 1),
        (332, 3, 1, 1), (338, 3, 1, extra_sample),
    ]
    header = struct.pack("<2sHI", b"II", 42, strip_offset + len(strip))
    directory = struct.pack("<H", len(tags)) + b"".join(struct.pack("<HHII", *tag) for tag in tags)
    path.write_bytes(header + depths + strip + directory + struct.pack("<I", 0))


class PlanningTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def args(self, source, output=None, **kwargs):
        return argparse.Namespace(input=source, output=output, recursive=kwargs.get("recursive", False), overwrite=kwargs.get("overwrite", False))

    def test_single_custom_output_and_existing_file_protection(self):
        source = self.root / "source.png"
        source.touch()
        output = self.root / "new folder" / "result.svg"
        _, output_root, jobs = cli.plan_jobs(self.args(source, output))
        self.assertEqual(output_root / jobs[0]["output"], output)
        output.write_text("keep me")
        with self.assertRaisesRegex(ValueError, "Output exists"):
            cli.plan_jobs(self.args(source, output))
        self.assertEqual(output.read_text(), "keep me")

    def test_directory_recursion_preserves_layout(self):
        (self.root / "one.PNG").touch()
        (self.root / "nested").mkdir()
        (self.root / "nested" / "two.jpeg").touch()
        (self.root / "ignore.svg").touch()
        (self.root / "linked.png").symlink_to(self.root / "one.PNG")
        _, _, flat = cli.plan_jobs(self.args(self.root))
        self.assertEqual([job["output"] for job in flat], ["one.svg"])
        _, _, recursive = cli.plan_jobs(self.args(self.root, recursive=True))
        self.assertEqual({job["output"] for job in recursive}, {"one.svg", "nested/two.svg"})

    def test_recursive_walk_skips_linked_directories_and_sorts_path_components(self):
        (self.root / "a").mkdir()
        (self.root / "a" / "child.png").touch()
        (self.root / "a-1.JPG").touch()
        (self.root / "linked").symlink_to(self.root / "a", target_is_directory=True)
        (self.root / "a" / "cycle").symlink_to(self.root, target_is_directory=True)
        _, _, jobs = cli.plan_jobs(self.args(self.root, recursive=True))
        self.assertEqual([job["input"] for job in jobs], ["a/child.png", "a-1.JPG"])

    def test_directory_enumeration_error_aborts_planning(self):
        inputs = self.root / "inputs"
        blocked = inputs / "blocked"
        blocked.mkdir(parents=True)
        (blocked / "hidden.png").touch()
        (inputs / "visible.png").touch()
        output = self.root / "output"
        scandir = os.scandir

        def deny_blocked(path):
            if Path(path) == blocked:
                raise PermissionError(13, "Permission denied", str(blocked))
            return scandir(path)

        with patch.object(os, "scandir", side_effect=deny_blocked):
            with self.assertRaisesRegex(PermissionError, "blocked"):
                cli.plan_jobs(self.args(inputs, output, recursive=True))
        self.assertFalse(output.exists())

    def test_manifest_uses_resolved_output_parent_within_the_mount(self):
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        real_parent = outputs / "actual"
        real_parent.mkdir(parents=True)
        for alias, target, stem in (("east", real_parent, "sun"), ("west", "actual", "moon")):
            (inputs / alias).mkdir(parents=True)
            (inputs / alias / f"{stem}.png").touch()
            (outputs / alias).symlink_to(target, target_is_directory=True)
        _, mount, jobs = cli.plan_jobs(self.args(inputs, outputs, recursive=True))
        self.assertEqual(mount, outputs)
        self.assertEqual(jobs, [
            {"input": "east/sun.png", "output": "actual/sun.svg"},
            {"input": "west/moon.png", "output": "actual/moon.svg"},
        ])
        (inputs / "west" / "sun.png").touch()
        with self.assertRaisesRegex(ValueError, "Multiple inputs"):
            cli.plan_jobs(self.args(inputs, outputs, recursive=True, overwrite=True))

    def test_output_parent_must_be_reachable_inside_the_mount(self):
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        outside = self.root / "outside"
        (inputs / "album").mkdir(parents=True)
        (inputs / "album" / "frame.png").touch()
        outputs.mkdir()
        outside.mkdir()
        (outputs / "album").symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "outside"):
            cli.plan_jobs(self.args(inputs, outputs, recursive=True, overwrite=True))
        self.assertEqual(list(outside.iterdir()), [])

    def test_directory_input_can_create_a_dangling_output_root_target(self):
        inputs = self.root / "inputs"
        inputs.mkdir()
        (inputs / "image.png").touch()
        selected = self.root / "vectors"
        selected.symlink_to("future/nested", target_is_directory=True)
        _, mount, jobs = cli.plan_jobs(self.args(inputs, selected))
        self.assertEqual(mount, self.root / "future" / "nested")
        self.assertTrue(selected.samefile(mount))
        self.assertEqual(jobs, [{"input": "image.png", "output": "image.svg"}])

    def test_single_file_can_create_a_dangling_output_parent_target(self):
        source = self.root / "source.png"
        source.touch()
        selected = self.root / "vectors"
        target = self.root / "new directory" / "nested"
        selected.symlink_to(target, target_is_directory=True)
        _, mount, jobs = cli.plan_jobs(self.args(source, selected / "result.svg"))
        self.assertEqual(mount, target)
        self.assertTrue(selected.samefile(mount))
        self.assertEqual(jobs, [{"input": "source.png", "output": "result.svg"}])

    def test_creating_a_mount_root_requires_a_traversable_link_target(self):
        inputs = self.root / "inputs"
        (inputs / "album").mkdir(parents=True)
        (inputs / "album" / "image.png").touch()
        selected = self.root / "selected"
        selected.symlink_to("missing/../future", target_is_directory=True)
        with self.assertRaises(FileNotFoundError):
            cli.plan_jobs(self.args(inputs, selected, recursive=True))
        outputs = self.root / "outputs"
        outputs.mkdir()
        (outputs / "album").symlink_to("../future", target_is_directory=True)
        with self.assertRaises(FileNotFoundError):
            cli.plan_jobs(self.args(inputs, outputs, recursive=True))
        self.assertFalse((self.root / "future").exists())

    def test_output_file_cannot_also_be_a_parent_directory(self):
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        (inputs / "icon.svg" / "nested").mkdir(parents=True)
        (inputs / "icon.svg" / "nested" / "part.png").touch()
        # These extensions place the competing parent before and after its child.
        for extension in ("png", "webp"):
            image = inputs / f"icon.{extension}"
            image.touch()
            with self.subTest(extension=extension), self.assertRaisesRegex(ValueError, "required as a directory"):
                cli.plan_jobs(self.args(inputs, outputs, recursive=True, overwrite=True))
            image.unlink()
        self.assertFalse(outputs.exists())

    def test_existing_file_cannot_be_an_output_ancestor(self):
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        (inputs / "album" / "nested").mkdir(parents=True)
        (inputs / "album" / "nested" / "frame.png").touch()
        outputs.mkdir()
        (outputs / "album").write_text("keep")
        with self.assertRaises(NotADirectoryError):
            cli.plan_jobs(self.args(inputs, outputs, recursive=True, overwrite=True))
        self.assertEqual((outputs / "album").read_text(), "keep")

    def test_untraversable_output_link_cannot_redirect_the_manifest(self):
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        (inputs / "alias" / "nested").mkdir(parents=True)
        (inputs / "alias" / "nested" / "frame.png").touch()
        (outputs / "actual").mkdir(parents=True)
        (outputs / "ordinary-file").touch()
        for target, error in (("ordinary-file/../actual", NotADirectoryError),
                              ("missing/../actual", FileNotFoundError)):
            link = outputs / "alias"
            link.symlink_to(target)
            with self.subTest(target=target), self.assertRaises(error):
                cli.plan_jobs(self.args(inputs, outputs, recursive=True, overwrite=True))
            with self.subTest(single=target), self.assertRaises(error):
                cli.plan_jobs(self.args(inputs / "alias" / "nested" / "frame.png", link / "frame.svg"))
            link.unlink()
        self.assertEqual(list((outputs / "actual").iterdir()), [])

    def test_single_input_must_be_reachable_by_its_requested_path(self):
        image = self.root / "image.png"
        image.touch()
        (self.root / "ordinary-file").touch()
        source = self.root / "alias.png"
        source.symlink_to("ordinary-file/../image.png")
        with self.assertRaises(NotADirectoryError):
            cli.plan_jobs(self.args(source, self.root / "result.svg"))

    def test_final_symlink_entries_keep_their_own_names_and_protections(self):
        source = self.root / "image.png"
        source.touch()
        entry = self.root / "publish.svg"
        unrelated = self.root / "other.svg"
        unrelated.write_text("keep")
        for target in (unrelated, self.root / "missing.svg"):
            entry.symlink_to(target)
            with self.subTest(target=target):
                with self.assertRaisesRegex(ValueError, "Output exists"):
                    cli.plan_jobs(self.args(source, entry))
                _, _, jobs = cli.plan_jobs(self.args(source, entry, overwrite=True))
                self.assertEqual(jobs, [{"input": "image.png", "output": "publish.svg"}])
                self.assertTrue(entry.is_symlink())
            entry.unlink()
        self.assertEqual(unrelated.read_text(), "keep")
        entry.symlink_to(source)
        with self.assertRaisesRegex(ValueError, "source image"):
            cli.plan_jobs(self.args(source, entry, overwrite=True))
        entry.unlink()
        entry.symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "directory"):
            cli.plan_jobs(self.args(source, entry, overwrite=True))

    def test_final_links_with_untraversable_targets_remain_replaceable(self):
        source = self.root / "source.png"
        source.touch()
        entry = self.root / "result.svg"
        (self.root / "existing-directory").mkdir()
        (self.root / "ordinary-file").touch()
        for target in ("missing/../existing-directory", "ordinary-file/../existing-directory"):
            entry.symlink_to(target)
            with self.subTest(target=target):
                with self.assertRaisesRegex(ValueError, "Output exists"):
                    cli.plan_jobs(self.args(source, entry))
                _, _, jobs = cli.plan_jobs(self.args(source, entry, overwrite=True))
                self.assertEqual(jobs, [{"input": "source.png", "output": "result.svg"}])
                self.assertTrue(entry.is_symlink())
            entry.unlink()

    def test_manifest_rejects_unrepresentable_input_and_output_names(self):
        raw = os.fsdecode(b"paint-\xff")
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        inputs.mkdir()
        bad = inputs / f"{raw}.png"
        good = inputs / "paint-\ufffd.png"
        bad.touch()
        good.touch()
        with self.assertRaisesRegex(ValueError, "valid UTF-8"):
            cli.plan_jobs(self.args(inputs, outputs))
        self.assertFalse(outputs.exists())
        bad.unlink()
        _, _, jobs = cli.plan_jobs(self.args(inputs, outputs))
        self.assertEqual(jobs[0]["input"], good.name)
        with self.assertRaisesRegex(ValueError, "valid UTF-8"):
            cli.plan_jobs(self.args(good, outputs / f"{raw}.svg"))
        (outputs / raw).mkdir()
        (outputs / "alias").symlink_to(raw, target_is_directory=True)
        (inputs / "alias").mkdir()
        (inputs / "alias" / "frame.png").touch()
        with self.assertRaisesRegex(ValueError, "valid UTF-8"):
            cli.plan_jobs(self.args(inputs, outputs, recursive=True))

    def test_single_file_output_requires_a_final_filename(self):
        source = self.root / "source.png"
        source.touch()
        for name in ("", ".", "/", "future/", "future/.", "future/.."):
            with self.subTest(name=name):
                run = subprocess.run([sys.executable, str(ROOT / "trace.py"), str(source), "-o", name],
                                     cwd=self.root, capture_output=True, text=True, timeout=10)
                self.assertEqual(run.returncode, 2)
                self.assertIn("must be a filename" if name else "must not be empty", run.stderr)
        self.assertFalse((self.root / "future").exists())

    def recording_podman(self):
        recorder = self.root / "podman"
        record = self.root / "podman-calls"
        recorder.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$PODMAN_CALLS"\nexit 1\n')
        recorder.chmod(0o700)
        env = {**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
               "PODMAN_CALLS": str(record), "LC_ALL": "C"}
        return env, record

    def test_empty_input_and_file_spelled_as_a_directory_stop_before_podman(self):
        (self.root / "source.png").touch()
        env, record = self.recording_podman()
        for name, diagnostic in (("", "must not be empty"), ("source.png/", "Not a directory"),
                                 ("source.png/.", "Not a directory")):
            with self.subTest(name=name):
                run = subprocess.run([sys.executable, str(ROOT / "trace.py"), name], cwd=self.root,
                                     env=env, capture_output=True, text=True, timeout=10)
                self.assertEqual(run.returncode, 2)
                self.assertIn(diagnostic, run.stderr)
                self.assertFalse(record.exists())

    def test_empty_directory_output_cannot_replace_a_file_in_the_working_directory(self):
        inputs = self.root / "images"
        inputs.mkdir()
        (inputs / "logo.png").touch()
        unrelated = self.root / "logo.svg"
        unrelated.write_text("keep")
        env, record = self.recording_podman()
        run = subprocess.run([sys.executable, str(ROOT / "trace.py"), str(inputs), "-o", "", "--overwrite"],
                             cwd=self.root, env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(run.returncode, 2)
        self.assertIn("Output path must not be empty", run.stderr)
        self.assertFalse(record.exists())
        self.assertEqual(unrelated.read_text(), "keep")
        for output, expected in ((None, inputs), (".", Path.cwd().resolve())):
            _, mount, _ = cli.plan_jobs(self.args(inputs, output, overwrite=True))
            self.assertEqual(mount, expected)

    def test_home_expansion_and_input_symlink_loop_use_cli_diagnostics(self):
        loop = self.root / "loop.png"
        loop.symlink_to(loop.name)
        source = self.root / "source.png"
        source.touch()
        missing_home = "~svg_tracer_nonexistent_account/image.png"
        for arguments in ([loop], [missing_home], [source, "-o", missing_home]):
            with self.subTest(arguments=arguments):
                run = subprocess.run([sys.executable, str(ROOT / "trace.py"), *map(str, arguments)],
                                     cwd=self.root, capture_output=True, text=True, timeout=10)
                self.assertEqual(run.returncode, 2)
                self.assertTrue(run.stderr.startswith("error:"), run.stderr)
                self.assertNotIn("Traceback", run.stderr)

    def test_older_pathlib_output_resolution_errors_use_the_planner_diagnostic(self):
        source = self.root / "source.png"
        source.touch()
        output = self.root / "publish.svg"
        output.symlink_to(output.name)
        resolve = Path.resolve

        def resolve_with_loop_error(path, *args, **kwargs):
            if path == output:
                raise RuntimeError("Symlink loop")
            return resolve(path, *args, **kwargs)

        with patch.object(Path, "resolve", resolve_with_loop_error):
            with self.assertRaisesRegex(ValueError, "Symlink loop"):
                cli.plan_jobs(self.args(source, output, overwrite=True))

    def test_colliding_stems_and_source_overwrite_are_rejected(self):
        source = self.root / "same.png"
        source.touch()
        (self.root / "same.jpg").touch()
        with self.assertRaisesRegex(ValueError, "Multiple inputs"):
            cli.plan_jobs(self.args(self.root, overwrite=True))
        with self.assertRaisesRegex(ValueError, "source image"):
            cli.plan_jobs(self.args(source, source, overwrite=True))

    def test_numeric_options_reject_nonfinite_and_out_of_range_values(self):
        parse = cli.number_in_range(float, 0.15, 6)
        for value in ("nan", "inf", "0", "7"):
            with self.subTest(value=value), self.assertRaises(argparse.ArgumentTypeError):
                parse(value)

    def test_large_integer_options_report_usage_errors_without_tracebacks(self):
        for option in ("--colors", "--min-area", "--max-size"):
            for value in ("9" * 1000, "-" + "9" * 1000):
                with self.subTest(option=option, negative=value.startswith("-")):
                    result = subprocess.run(
                        [sys.executable, str(ROOT / "trace.py"), "unused.png", option, value],
                        capture_output=True, text=True, timeout=10,
                    )
                    self.assertEqual(result.returncode, 2)
                    self.assertIn(f"argument {option}: Expected", result.stderr)
                    self.assertNotIn("Traceback", result.stderr)


@unittest.skipUnless(os.environ.get("SVG_TRACER_PODMAN_TESTS") == "1", "Set SVG_TRACER_PODMAN_TESTS=1 to run real containers")
class ContainerTests(unittest.TestCase):
    def setUp(self):
        # These paths must be visible to Podman's host, including inside our development container.
        work = ROOT / ".quality-work"
        work.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix="cli-test-", dir=work)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.project = self.root / "source tree"
        self.project.mkdir()
        for name in ("trace.py", "tracer.js"):
            shutil.copy2(ROOT / name, self.project / name)
        shutil.copytree(ROOT / "cli", self.project / "cli", ignore=shutil.ignore_patterns("node_modules"))

    def run_cli(self, *args, status=0):
        result = subprocess.run([sys.executable, str(self.project / "trace.py"), *map(str, args)], cwd=self.root, capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, status, (result.stdout + result.stderr)[-8000:])
        return result

    def test_single_file_dimensions_background_and_overwrite(self):
        source = self.root / "input with spaces.png"
        output = self.root / "output with spaces" / "result.svg"
        png(source)
        self.run_cli(source, "-o", output, "--colors", "2", "--remove-background", "--max-size", "32")
        xml = ET.parse(output).getroot()
        self.assertEqual((xml.attrib["width"], xml.attrib["height"]), ("80", "60"))
        self.assertEqual({element.attrib["fill"] for element in xml.iter() if "fill" in element.attrib}, {"#143cc8"})
        previous = output.read_bytes()
        self.run_cli(source, "-o", output, status=2)
        self.assertEqual(output.read_bytes(), previous)
        self.run_cli(source, "-o", output, "--overwrite", "--colors", "2")
        self.assertIn("#ffffff", output.read_text())

    def test_directory_continues_after_bad_input_and_preserves_previous_svg(self):
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        png(inputs / "nested" / "transparent.png", transparent=True)
        (inputs / "bad.png").write_bytes(b"not an image")
        outputs.mkdir()
        (outputs / "bad.svg").write_text("previous output")
        self.run_cli(inputs, "-o", outputs, "--recursive", "--overwrite", status=1)
        self.assertEqual((outputs / "bad.svg").read_text(), "previous output")
        xml = ET.parse(outputs / "nested" / "transparent.svg").getroot()
        self.assertEqual({element.attrib["fill"] for element in xml.iter() if "fill" in element.attrib}, {"#143cc8"})
        self.assertFalse(list(outputs.rglob("*.tmp")))

    def test_tiff_alpha_and_first_avif_item_in_a_mixed_batch(self):
        inputs, outputs = self.root / "inputs", self.root / "outputs"
        inputs.mkdir()
        outputs.mkdir()
        cmyk_tiff(inputs / "a-auxiliary.png", bits=8, extra_sample=0)  # Detect TIFF from its contents.
        cmyk_tiff(inputs / "b-high-depth.tif", bits=16, extra_sample=2)
        cmyk_tiff(inputs / "c-alpha.tif", bits=8, extra_sample=2)
        # Authored blue and orange stills in item order. The AVIF's primary item is orange.
        shutil.copyfile(ROOT / "tests" / "fixtures" / "first-item.avif", inputs / "d-collection.avif")
        previous = b"<svg><!-- existing artwork --></svg>"
        for stem in ("a-auxiliary", "b-high-depth"):
            (outputs / f"{stem}.svg").write_bytes(previous)
        result = self.run_cli(inputs, "-o", outputs, "--overwrite", "--max-size", "32", status=1)
        self.assertIn("2 succeeded; 2 failed.", result.stdout)
        self.assertRegex(result.stderr, r"a-auxiliary\.png: .*ExtraSamples.*RGB or RGBA PNG")
        self.assertRegex(result.stderr, r"b-high-depth\.tif: .*cmyk ushort.*RGB or RGBA PNG")
        for stem in ("a-auxiliary", "b-high-depth"):
            self.assertEqual((outputs / f"{stem}.svg").read_bytes(), previous)
        alpha = ET.parse(outputs / "c-alpha.svg").getroot()
        self.assertEqual((alpha.get("width"), alpha.get("height"), alpha.get("viewBox")), ("20", "40", "0 0 16 32"))
        self.assertEqual({e.get("fill") for e in alpha if "fill" in e.attrib}, {"#ffffff"})
        rect = alpha.find("{http://www.w3.org/2000/svg}rect")
        self.assertIsNotNone(rect)
        self.assertEqual((rect.get("x"), rect.get("width")), ("0", "16"))
        top = float(rect.get("y"))
        self.assertAlmostEqual(top, 16, delta=0.5)  # Partial source opacity shifts the resized edge.
        self.assertAlmostEqual(top + float(rect.get("height")), 32)
        first = ET.parse(outputs / "d-collection.svg").getroot()
        self.assertEqual((first.get("width"), first.get("height"), first.get("viewBox")), ("20", "12", "0 0 20 12"))
        self.assertEqual({e.get("fill") for e in first if "fill" in e.attrib}, {"#246dd6"})

    def test_profiled_16bit_png_paints_are_converted_to_srgb(self):
        # Authored sRGB swatches encoded at 16 bits with sRGB and Display P3
        # profiles. A decoder that only reduces P3 channel depth shifts green's
        # red channel by more than 80 levels before the tracer sees the pixels.
        inputs, outputs = self.root / "profiled", self.root / "vectors"
        inputs.mkdir()
        for profile in ("srgb", "p3"):
            name = f"profiled-{profile}-16.png"
            shutil.copyfile(ROOT / "tests" / "fixtures" / name, inputs / name)
        result = self.run_cli(inputs, "-o", outputs, "--max-size", "64", "--colors", "6", "--noise", "0", "--min-area", "0")
        self.assertIn("2 succeeded; 0 failed.", result.stdout)
        expected = [(240, 30, 20), (20, 230, 30), (30, 40, 230),
                    (200, 100, 20), (40, 100, 180), (120, 90, 160)]
        for profile in ("srgb", "p3"):
            with self.subTest(profile=profile):
                svg = ET.parse(outputs / f"profiled-{profile}-16.svg").getroot()
                self.assertEqual((svg.get("width"), svg.get("height")), ("56", "8"))
                fills = {element.get("fill") for element in svg if "fill" in element.attrib}
                self.assertEqual(len(fills), len(expected))
                paints = [tuple(int(fill[i:i + 2], 16) for i in (1, 3, 5)) for fill in fills]
                for paint in expected:
                    # The ICC round trip and final 8-bit conversion can round
                    # low channels by a few levels; the wrong gamut is distinct.
                    self.assertTrue(any(max(abs(a - b) for a, b in zip(paint, actual)) <= 6
                                        for actual in paints), (paint, paints))

    def test_updated_core_and_local_dependency_are_used_without_rebuilding(self):
        source = self.root / "input.png"
        output = source.with_suffix(".svg")
        png(source)
        self.run_cli(source)
        self.assertNotIn("data-current-core", output.read_text())
        with (self.project / "tracer.js").open("a") as file:
            file.write("""
const originalFactory = module.exports.createTracer;
module.exports.createTracer = () => {
    const original = originalFactory();
    return { trace(...args) {
        const fs = require('node:fs');
        for (const filename of ['/source/tracer.js', '/input/input.png']) {
            try {
                fs.closeSync(fs.openSync(filename, 'a'));
            } catch (error) {
                if (error.code === 'EROFS') continue;
                throw error;
            }
            throw new Error(`${filename} is writable`);
        }
        const result = original.trace(...args);
        const marker = require('./marker.cjs');
        result.svg = result.svg.replace('<svg', `<svg data-current-core="${marker}"`);
        return result;
    }};
};
""")
        marker = self.project / "marker.cjs"
        marker.write_text("module.exports = 'first';\n")
        self.run_cli(source, "--overwrite")
        self.assertEqual(ET.parse(output).getroot().attrib["data-current-core"], "first")
        marker.write_text("module.exports = 'second';\n")
        result = self.run_cli(source, "--overwrite")
        self.assertEqual(ET.parse(output).getroot().attrib["data-current-core"], "second")
        self.assertNotIn("STEP 1/", result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
