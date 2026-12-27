"""Run the whole pytest suite in parallel, and prove that nothing was left out.

    python tools/run_all_tests.py [processes] [repository]

Fails unless every test collected from every ``tests/test_*.py`` reported a result: a
runner that quietly skips files hides failures. Plain ``python -m pytest`` runs the same
tests one after another. One replay test alone takes about five minutes.
"""

from __future__ import annotations

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ElementTree

ENV = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
PYTEST = [sys.executable, "-m", "pytest", "-p", "no:cacheprovider"]
# Slow files are divided: these by test, and any file with many tests into three.
BY_TEST = re.compile(r"replay|weekend_window|independence_week|solar_delay")
MANY = 60


def collect(repo: Path) -> list[str]:
    found = subprocess.run(
        [*PYTEST, "-o", "addopts=", "--collect-only", "-q"],
        cwd=repo,
        capture_output=True,
        text=True,
        env=ENV,
    )
    tests = [
        line.strip()
        for line in found.stdout.splitlines()
        if re.match(r"tests[/\\]test_\S+\.py::", line)
    ]
    stated = re.search(r"(\d+) tests? collected", found.stdout)
    if found.returncode or stated is None or int(stated.group(1)) != len(tests):
        sys.exit(f"Collection failed; listed {len(tests)}.\n{found.stdout[-1500:]}")
    return tests


def file_of(test: str) -> str:
    return test.split("::")[0].replace("\\", "/")


def divide(tests: list[str]) -> list[list[str]]:
    """Pytest arguments per process: whole files, or groups of tests of a slow one."""
    slow, whole = [], []
    for name, count in Counter(map(file_of, tests)).most_common():
        functions = list(dict.fromkeys(t.split("[")[0] for t in tests if file_of(t) == name))
        parts = len(functions) if BY_TEST.search(name) else 3 if count >= MANY else 1
        groups = [functions[i::parts] for i in range(parts)]
        if parts == 1:
            whole.append([name])
        else:
            (slow if BY_TEST.search(name) else whole).extend(g for g in groups if g)
    return slow + whole


def run(repo: Path, job: list[str], report: Path):
    started = time.time()
    result = subprocess.run(
        [*PYTEST, f"--junitxml={report}", *job], cwd=repo, capture_output=True, text=True, env=ENV
    )
    suite = ElementTree.parse(report).getroot()
    suite = suite if suite.tag == "testsuite" else suite[0]
    counts = {key: int(suite.get(key)) for key in ("tests", "failures", "errors", "skipped")}
    return job, result, counts, round(time.time() - started, 1)


def main() -> int:
    processes = int(sys.argv[1]) if len(sys.argv) > 1 else 8
    repo = Path(sys.argv[2] if len(sys.argv) > 2 else Path(__file__).parents[1]).resolve()
    started = time.time()
    tests = collect(repo)
    on_disk = {f"tests/{path.name}" for path in repo.glob("tests/test_*.py")}
    missing = sorted(on_disk - set(map(file_of, tests)))
    total: Counter = Counter()
    slowest = []
    with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(processes) as pool:
        jobs = enumerate(divide(tests))
        for job, result, counts, seconds in pool.map(
            lambda item: run(repo, item[1], Path(folder) / f"{item[0]}.xml"), jobs
        ):
            total.update(counts)
            slowest.append((seconds, job[0]))
            if result.returncode:
                print(f"--- failing group starting at {job[0]}")
                lines = result.stdout.splitlines()
                print(
                    "\n".join(x for x in lines if x.startswith(("FAILED", "ERROR", "E  ")))[:2500]
                )
    bad = total["failures"] + total["errors"]
    passed = total["tests"] - bad - total["skipped"]
    print(f"files on disk {len(on_disk)}, without a collected test {missing}")
    print(
        f"collected {len(tests)}, reported {total['tests']}, passed {passed}, "
        f"skipped {total['skipped']}, failed {bad}, {round(time.time() - started)} s"
    )
    print("slowest", sorted(slowest, reverse=True)[:3])
    return int(bool(bad or missing or total["tests"] != len(tests)))


if __name__ == "__main__":
    sys.exit(main())
