"""Configuration loading."""
from __future__ import annotations

from pathlib import Path

import yaml
from dotenv import load_dotenv

DEFAULT_CONFIG = "config.yaml"


def _resolve_path(value: str, root: Path) -> str:
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = root / path
    return str(path.resolve())


def load_config(path: str | Path = DEFAULT_CONFIG) -> dict:
    load_dotenv()  # read .env in the current working directory
    p = Path(path)
    if not p.exists():
        raise FileNotFoundError(f"Config file not found: {p.resolve()}")
    with p.open(encoding="utf-8") as f:
        cfg = yaml.safe_load(f) or {}
    if "paths" not in cfg:
        cfg["paths"] = {}
    root = p.resolve().parent
    for key, value in list(cfg["paths"].items()):
        if isinstance(value, str) and value.strip():
            cfg["paths"][key] = _resolve_path(value, root)
    return cfg
