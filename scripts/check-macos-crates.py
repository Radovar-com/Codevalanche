#!/usr/bin/env python3
"""Check every desktop Rust package for macOS without linking or running it.

Requires Python 3.11+, rustup's pinned toolchain, and the requested target:
  rustup toolchain install 1.100.1 --profile minimal --target aarch64-apple-darwin
  python3 scripts/check-macos-crates.py --log-dir /tmp/astra122-cargo

Inherited proxy, CA trust, and Cargo configuration are preserved. No release
build, packaging, signing, dependency update, or target execution is performed.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import shlex
import subprocess
import sys
import tomllib


ROOT = Path(__file__).resolve().parents[1]
TEST_HELPERS = {"argv-echo", "codevalanche-harness-probe", "fake-engine"}


def packages(include_workspaces=False):
    for manifest in sorted((ROOT / "desktop").rglob("Cargo.toml")):
        # Do not descend into generated Cargo output or dependency checkouts.
        relative = manifest.relative_to(ROOT)
        if any(part in {"target", "node_modules", ".git"} for part in relative.parts):
            continue
        data = tomllib.loads(manifest.read_text())
        if "package" not in data:
            if include_workspaces and "workspace" in data:
                yield "workspace:" + str(relative.parent), relative, [], False
            continue
        name = data["package"]["name"]
        yield name, relative, [], name in TEST_HELPERS
        if name == "codevalanche-webview-security":
            yield name, relative, ["macos-delegate"], False


def first_errors(output):
    lines = output.splitlines()
    errors = [line.strip() for line in lines if line.startswith("error")]
    return errors[:5] or lines[-5:]


def revision():
    return subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True).stdout.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cargo", default="cargo")
    parser.add_argument("--toolchain", default="1.100.1")
    parser.add_argument("--target", default="aarch64-apple-darwin")
    parser.add_argument("--log-dir", type=Path, default=ROOT / "test-results" / "astra122-cargo")
    parser.add_argument("--target-dir", type=Path)
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--only", action="append", default=[], help="Check only named packages; repeatable")
    parser.add_argument("--include-test-helpers", action="store_true")
    parser.add_argument("--include-workspaces", action="store_true", help="Also check each virtual workspace with --workspace")
    parser.add_argument("--list", action="store_true", help="Print commands without running them")
    args = parser.parse_args()
    if args.jobs < 1:
        parser.error("--jobs must be positive")
    items = [item for item in packages(args.include_workspaces) if (args.include_test_helpers or not item[3])
             and (not args.only or item[0] in args.only)]
    unknown = set(args.only) - {item[0] for item in items}
    if unknown:
        parser.error("Unknown or excluded package(s): " + ", ".join(sorted(unknown)))
    log_dir = args.log_dir.resolve()
    target_dir = (args.target_dir or log_dir / "target").resolve()
    environment = os.environ.copy()
    environment["CARGO_TARGET_DIR"] = str(target_dir)
    environment["CARGO_TERM_COLOR"] = "never"
    results = []
    source_revision = revision()
    if not args.list:
        log_dir.mkdir(parents=True, exist_ok=True)
    for name, manifest, features, helper in items:
        workspace = name.startswith("workspace:")
        command = [args.cargo, "+" + args.toolchain, "check", "--locked", "--target", args.target,
                   "--manifest-path", str(manifest), "--jobs", str(args.jobs)]
        command += ["--workspace"] if workspace else ["-p", name]
        if features:
            command += ["--features", ",".join(features)]
        identifier = name.replace(":", "-").replace("/", "-") + ("-" + "-".join(features) if features else "")
        if args.list:
            print(shlex.join(command))
            continue
        started = datetime.now(timezone.utc)
        log_path = log_dir / ("astra122-cargo-" + identifier + ".log")
        with log_path.open("w") as log:
            log.write("$ " + shlex.join(command) + "\n")
            log.flush()
            completed = subprocess.run(command, cwd=ROOT, env=environment, stdout=log,
                                       stderr=subprocess.STDOUT)
        ended = datetime.now(timezone.utc)
        result = {"package": name, "manifest": str(manifest), "features": features,
                  "test_helper": helper, "scope": "workspace" if workspace else "package",
                  "command": command, "exit_code": completed.returncode,
                  "status": "PASS" if completed.returncode == 0 else "FAIL",
                  "started_at": started.isoformat(), "ended_at": ended.isoformat(),
                  "duration_seconds": round((ended - started).total_seconds(), 2),
                  "log": str(log_path),
                  "errors": [] if completed.returncode == 0 else first_errors(log_path.read_text(errors="replace"))}
        results.append(result)
        # Persist after each package so interrupted runs retain their evidence.
        summary = {"toolchain": args.toolchain, "target": args.target, "host": platform.platform(),
                   "target_dir": str(target_dir), "source_revision_at_start": source_revision,
                   "source_revision_now": revision(), "real_macos_execution": "NOT RUN",
                   "results": results}
        (log_dir / "astra122-cargo-summary.json").write_text(json.dumps(summary, indent=2) + "\n")
        print(f"{result['status']} {identifier} ({result['duration_seconds']}s)", flush=True)
        for error in result["errors"]:
            print("  " + error, flush=True)
    return int(any(result["exit_code"] != 0 for result in results))


if __name__ == "__main__":
    sys.exit(main())
