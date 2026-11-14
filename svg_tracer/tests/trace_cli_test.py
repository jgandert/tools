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
