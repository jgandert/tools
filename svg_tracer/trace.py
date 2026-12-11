#!/usr/bin/env python3
"""Trace raster files with the adjacent tracer.js, using Bun in Podman."""

import argparse
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys


EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".tif", ".tiff", ".avif"}
ROOT = Path(__file__).resolve().parent


def number_in_range(kind, minimum, maximum):
    def parse(value):
        try:
            number = kind(value)
        except ValueError:
            raise argparse.ArgumentTypeError(f"Expected a {kind.__name__}") from None
        # Finite bounds reject NaN and infinities too, without converting an
        # arbitrarily large Python integer to a float (which can overflow).
        if not minimum <= number <= maximum:
            raise argparse.ArgumentTypeError(f"Expected {minimum} through {maximum}")
        return number

    return parse


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="Raster file or directory of raster files")
    parser.add_argument("-o", "--output", help="SVG filename for a file, or output directory for a directory; default: beside each input")
    parser.add_argument("-r", "--recursive", action="store_true", help="Include subdirectories, preserving their layout")
    parser.add_argument("--overwrite", action="store_true", help="Replace existing SVGs after successful tracing")
    parser.add_argument("--colors", type=number_in_range(int, 0, 64), help="Paint count including background; 0 means Auto")
    parser.add_argument("--tolerance", type=number_in_range(float, 0.15, 6), help="Boundary tolerance in working pixels; lower retains detail")
    parser.add_argument("--noise", type=number_in_range(float, 0, 40), help="Noise cleanup strength; 0 disables cleanup")
    parser.add_argument("--min-area", type=number_in_range(int, 0, 10000), help="Minimum region area in working pixels; 0 disables area merging")
    parser.add_argument("--max-size", type=number_in_range(int, 32, 2000), default=1024, help="Maximum working dimension (default: 1024); SVG retains original dimensions")
    for flag, help_text in [
        ("remove-background", "Remove the dominant border-connected background"),
        ("preserve-details", "Protect thin outlines and small accents"),
        ("smooth-junctions", "Continue smooth curves through junctions"),
    ]:
        parser.add_argument(f"--{flag}", action=argparse.BooleanOptionalAction, default=None, help=help_text)
    return parser, parser.parse_args()


def raster_files(root, recursive):
    pending = [root]
    files = []
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                path = Path(entry.path)
                if path.suffix.lower() in EXTENSIONS and entry.is_file(follow_symlinks=False):
                    files.append(path.relative_to(root))
                elif recursive and entry.is_dir(follow_symlinks=False):
                    pending.append(path)
    return sorted(files)


def resolved(path, *, strict=False):
    try:
        return path.resolve(strict=strict)
    except RuntimeError as error:
        # Python 3.10–3.12 report a symlink loop as RuntimeError.
        raise ValueError(str(error)) from error


def expanded_name(argument):
    name = os.path.expanduser(os.fspath(argument))
    if name.startswith("~"):
        raise ValueError(f"Could not determine home directory for {argument}")
    return name


def output_parent(path, *, mounted_root=False):
    # The host creates the selected mount root. Under that mount, the runner
    # can create missing directories but needs existing directory links to work.
    missing = []
    while True:
        try:
            mode = path.stat().st_mode
        except FileNotFoundError:
            if path.name == "..":
                raise
            if path.is_symlink():
                if not mounted_root:
                    raise
                path = path.parent / path.readlink()
            else:
                missing.append(path.name)
                path = path.parent
            continue
        if not stat.S_ISDIR(mode):
            raise NotADirectoryError(f"Output parent is not a directory: {path}")
        return resolved(path, strict=True).joinpath(*reversed(missing))


def check_output(destination, source, overwrite):
    if destination == source:
        raise ValueError("Output must not replace the source image")
    try:
        mode = destination.lstat().st_mode
    except FileNotFoundError:
        return
    if stat.S_ISLNK(mode):
        target = resolved(destination)
        if target == source:
            raise ValueError("Output must not replace the source image")
        is_directory = destination.is_dir()
    else:
        is_directory = stat.S_ISDIR(mode)
    if is_directory:
        raise ValueError(f"Output is a directory: {destination}")
    if not overwrite:
        raise ValueError(f"Output exists: {destination}; use --overwrite to replace it")


def manifest_path(path):
    name = path.as_posix()
    try:
        name.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ValueError(f"Job path must be valid UTF-8: {name!r}") from error
    return name


def plan_jobs(args):
    name = expanded_name(args.input)
    if not name:
        raise ValueError("Input path must not be empty")
    # stat the supplied spelling before pathlib removes a trailing slash or dot.
    source_mode = os.stat(name).st_mode
    source = resolved(Path(name), strict=True)
    if args.output is not None and not os.fspath(args.output):
        raise ValueError("Output path must not be empty")
    output = Path(expanded_name(args.output)) if args.output is not None else None
    if stat.S_ISREG(source_mode):
        if args.recursive:
            raise ValueError("--recursive requires a directory")
        if source.suffix.lower() not in EXTENSIONS:
            raise ValueError(f"Unsupported raster extension: {source.suffix}")
        # pathlib normalizes away a trailing slash or dot. Both request a directory.
        if output is not None and os.path.basename(args.output) in ("", ".", ".."):
            raise ValueError("For a single input, --output must be a filename")
        output = output or source.with_suffix(".svg")
        input_root, output_root = source.parent, output_parent(output.parent, mounted_root=True)
        paths = [(Path(source.name), Path(output.name))]
    elif stat.S_ISDIR(source_mode):
        input_root = source
        output_root = output_parent(output, mounted_root=True) if output is not None else source
        paths = ((path, path.with_suffix(".svg")) for path in raster_files(source, args.recursive))
    else:
        raise ValueError("Input must be a regular file or directory")

    jobs = []
    parents = {Path("."): Path(".")}
    required_directories = set()
    outputs = set()
    for input_path, output_path in paths:
        parent = output_path.parent
        if parent not in parents:
            actual_parent = output_parent(output_root / parent)
            try:
                relative_parent = actual_parent.relative_to(output_root)
            except ValueError:
                raise ValueError(f"Output directory is outside {output_root}: {actual_parent}") from None
            parents[parent] = relative_parent
            required_directories.add(relative_parent)
            required_directories.update(relative_parent.parents)
        # The runner replaces the final directory entry. Resolve only its parent,
        # and pass that same location relative to the bind mount in the manifest.
        destination = parents[parent] / output_path.name
        if destination in outputs:
            raise ValueError(f"Multiple inputs would write {output_root / destination}; rename one input")
        outputs.add(destination)
        check_output(output_root / destination, input_root / input_path, args.overwrite)
        jobs.append({"input": manifest_path(input_path), "output": manifest_path(destination)})
    if not jobs:
        raise ValueError("No supported raster files found")
    conflicts = outputs & required_directories
    if conflicts:
        raise ValueError(f"Output is also required as a directory: {output_root / min(conflicts)}")
    output_root.mkdir(parents=True, exist_ok=True)
    return input_root, output_root, jobs


def mount(source, target, readonly=True):
    stream = io.StringIO()
    fields = ["type=bind", f"src={source}", f"target={target}"]
    if readonly:
        fields.append("readonly")
    csv.writer(stream, lineterminator="").writerow(fields)
    return ["--mount", stream.getvalue()]


def main():
    parser, args = arguments()
    try:
        input_root, output_root, jobs = plan_jobs(args)
        if not shutil.which("podman"):
            raise ValueError("Podman is required and must be on PATH")
        core = ROOT / "tracer.js"
        runner = ROOT / "cli" / "run.mjs"
        for path in (core, runner):
            if not path.is_file():
                raise ValueError(f"Missing local source: {path}")

        context = ROOT / "cli"
        digest = hashlib.sha256()
        for name in ("Containerfile", "package.json", "bun.lock"):
            digest.update((context / name).read_bytes())
        image = f"localhost/svg-tracer-bun:{digest.hexdigest()[:16]}"
        exists = subprocess.run(["podman", "image", "exists", image], check=False)
        if exists.returncode == 1:
            subprocess.run(["podman", "build", "--tag", image, str(context)], check=True)
        elif exists.returncode != 0:
            raise ValueError("Podman could not inspect its image storage")

        options = {}
        for source, target in [
            ("colors", "colors"), ("tolerance", "tolerance"), ("noise", "noise"),
            ("min_area", "minArea"), ("remove_background", "removeBackground"),
            ("preserve_details", "preserveDetails"), ("smooth_junctions", "smoothJunctions"),
        ]:
            value = getattr(args, source)
            if value is not None:
                options[target] = value

        command = ["podman", "run", "--rm", "-i", "--userns=keep-id", "--network=none", "--security-opt=label=disable"]
        command += mount(ROOT, "/source")
        command += mount(input_root, "/input")
        command += mount(output_root, "/output", readonly=False)
        command += [image, "bun", "/source/cli/run.mjs"]
        config = {"jobs": jobs, "options": options, "maxSize": args.max_size, "overwrite": args.overwrite}
        result = subprocess.run(command, input=json.dumps(config), text=True, check=False)
        return result.returncode
    except (OSError, ValueError) as error:
        parser.exit(2, f"error: {error}\n")
    except subprocess.CalledProcessError as error:
        return error.returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
