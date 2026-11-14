#!/usr/bin/env python3
"""Trace raster files with the adjacent tracer.js, using Bun in Podman."""

import argparse
import csv
import hashlib
import io
import json
from pathlib import Path
import shutil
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
    parser.add_argument("input", type=Path, help="Raster file or directory of raster files")
    parser.add_argument("-o", "--output", type=Path, help="SVG filename for a file, or output directory for a directory; default: beside each input")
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


def plan_jobs(args):
    source = args.input.expanduser().resolve(strict=True)
    if source.is_file():
        if args.recursive:
            raise ValueError("--recursive requires a directory")
        if source.suffix.lower() not in EXTENSIONS:
            raise ValueError(f"Unsupported raster extension: {source.suffix}")
        output = args.output.expanduser().absolute() if args.output else source.with_suffix(".svg")
        if output.is_dir():
            raise ValueError("For a single input, --output must be a filename")
        input_root, output_root = source.parent, output.parent.resolve()
        jobs = [{"input": source.name, "output": output.name}]
    elif source.is_dir():
        input_root = source
        output_root = args.output.expanduser().resolve() if args.output else source
        candidates = source.rglob("*") if args.recursive else source.iterdir()
        files = sorted(path for path in candidates if not path.is_symlink() and path.is_file() and path.suffix.lower() in EXTENSIONS)
        jobs = [{"input": path.relative_to(source).as_posix(), "output": path.relative_to(source).with_suffix(".svg").as_posix()} for path in files]
    else:
        raise ValueError("Input must be a regular file or directory")
    if not jobs:
        raise ValueError("No supported raster files found")
    outputs = set()
    for job in jobs:
        destination = output_root / job["output"]
        if destination in outputs:
            raise ValueError(f"Multiple inputs would write {destination}; rename one input")
        outputs.add(destination)
        if destination.resolve() == (input_root / job["input"]).resolve():
            raise ValueError("Output must not replace the source image")
        if destination.is_dir():
            raise ValueError(f"Output is a directory: {destination}")
        if (destination.exists() or destination.is_symlink()) and not args.overwrite:
            raise ValueError(f"Output exists: {destination}; use --overwrite to replace it")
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
