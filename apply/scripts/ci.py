from __future__ import annotations

import subprocess
import sys

COMMANDS = (
    ("compile", [sys.executable, "-m", "compileall", "-q", "app", "main.py", "tests"]),
    ("tests", [sys.executable, "-m", "pytest", "-q"]),
    ("ruff", [sys.executable, "-m", "ruff", "check", "."]),
    ("mypy", [sys.executable, "-m", "mypy"]),
)


def main() -> int:
    for name, command in COMMANDS:
        print(f"[ci] {name}: {' '.join(command)}")
        result = subprocess.run(command, check=False)
        if result.returncode:
            return result.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
