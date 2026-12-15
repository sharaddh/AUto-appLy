from __future__ import annotations

from pathlib import Path

from app.config import load_config


def test_load_config_resolves_paths_relative_to_config(tmp_path: Path):
    config = tmp_path / "config.yaml"
    config.write_text(
        "paths:\n"
        "  output_dir: out\n"
        "  base_resume: ../resume/master.tex\n",
        encoding="utf-8",
    )

    loaded = load_config(config)

    assert Path(loaded["paths"]["output_dir"]) == (tmp_path / "out").resolve()
    assert Path(loaded["paths"]["base_resume"]) == (tmp_path / ".." / "resume" / "master.tex").resolve()


def test_load_config_keeps_absolute_paths(tmp_path: Path):
    absolute = (tmp_path / "absolute" / "master.tex").resolve()
    config = tmp_path / "config.yaml"
    config.write_text(f'paths:\n  base_resume: "{absolute.as_posix()}"\n', encoding="utf-8")

    assert load_config(config)["paths"]["base_resume"] == str(absolute)
