"""CLI entry point for the resume-tailoring multi-agent pipeline.

Usage:
    python main.py --jd job.txt
    python main.py --jd "Paste the full job description text here..."
    python main.py --jd https_posting.pdf --company Acme --role "Backend Engineer"
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from contextlib import suppress
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent


def _env_file() -> Path:
    override = os.environ.get("APPLY_ENV_FILE")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".apply" / ".env"

def _force_utf8(stream) -> None:
    reconfigure = getattr(stream, "reconfigure", None)
    if reconfigure:
        with suppress(OSError, ValueError):
            reconfigure(encoding="utf-8")


def _write_result(path: str, payload: dict) -> None:
    """Atomically write the optional caller-facing result envelope."""
    if not path:
        return
    try:
        target = Path(path).expanduser()
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(target.suffix + ".tmp")
        tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp.replace(target)
    except OSError as e:
        print(f"WARNING: could not write --result-json: {e}", file=sys.stderr)


_force_utf8(sys.stdout)
_force_utf8(sys.stderr)


def _load_jd(value: str) -> str:
    if value == "-":
        return sys.stdin.read().strip()
    p = Path(value)
    if p.exists() and p.is_file():
        from app.textutil import load_text

        return load_text(p)
    return value


def _load_base(path: str):
    from app.base_resume import parse_base_resume

    p = Path(path)
    if not p.exists():
        raise FileNotFoundError(f"Base resume not found: {p}")
    if p.suffix.lower() not in (".tex", ".latex"):
        raise ValueError(
            f"Base resume must be a .tex/.latex file so it can be parsed into structured "
            f"facts. Got: {p.suffix}. Point config paths.base_resume to your .tex master."
        )
    resume = parse_base_resume(p.read_text(encoding="utf-8", errors="ignore"))
    if not resume.get("experience") and not resume.get("projects"):
        raise ValueError(
            "Could not parse any experience/projects from the base resume. "
            "Make sure it uses the supported command-based LaTeX template "
            "(\\resumeSubheading, \\resumeProjectHeading, \\resumeItem)."
        )
    return resume


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Tailor a resume to a job description with a multi-agent LangGraph pipeline."
    )
    ap.add_argument("--jd", required=True, help="Path to a .txt/.md/.pdf JD, '-' for stdin, or the raw JD text.")
    ap.add_argument("--company", default="", help="Override company name (used for output folder + prompts).")
    ap.add_argument("--role", default="", help="Override job title.")
    ap.add_argument("--base", default="", help="Override path to the base .tex resume.")
    ap.add_argument("--out", default="", help="Override output directory.")
    ap.add_argument("--config", default=str(BASE_DIR / "config.yaml"), help="Path to config.yaml.")
    ap.add_argument("--no-cover-letter", action="store_true", help="Skip cover letter generation.")
    ap.add_argument("--force", action="store_true", help="Tailor even when the fit gate says SKIP.")
    ap.add_argument(
        "--result-json",
        default="",
        help="Write a machine-readable result envelope to this path (also on errors).",
    )
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--mock", action="store_true", help="Run offline with deterministic fixtures.")
    mode.add_argument("--ollama", action="store_true", help="Use local Ollama llama3.2:3b.")
    mode.add_argument("--live", action="store_true", help="Run free-model Live mode (zero cost).")
    args = ap.parse_args()

    def finish(code: int, **fields) -> int:
        """Return ``code`` and, when requested, persist the caller-facing envelope."""
        if args.result_json:
            payload = {
                "schema_version": "1.0",
                "outcome": fields.pop("outcome", None),
                "exit_code": code,
            }
            payload.update(fields)
            _write_result(args.result_json, payload)
        return code

    from dotenv import load_dotenv

    env_file = _env_file()
    if not env_file.exists():
        env_file = BASE_DIR / ".env"
    load_dotenv(env_file)  # explicit, so it works from any cwd

    from app.config import load_config
    from app.graph import build_graph
    from app.llm import ProviderError, build_client
    from app.nodes import Pipeline
    from app.obs.logging import configure_logging, get_logger
    from app.outcome import (
        EXIT_ERROR,
        EXIT_INPUT,
        EXIT_PROVIDER,
        classify_outcome,
    )

    configure_logging()
    pipeline_log = get_logger("apply.pipeline").info
    try:
        cfg = load_config(args.config)
    except Exception as e:  # config/YAML/OS errors are caller-facing input errors
        print(f"ERROR loading config: {e}", file=sys.stderr)
        return finish(EXIT_INPUT, error="config", message=str(e))
    if args.mock:
        cfg.setdefault("provider", {})["mode"] = "mock"
    if args.ollama:
        cfg.setdefault("provider", {})["mode"] = "ollama"
    if args.live:
        cfg.setdefault("provider", {})["mode"] = "live"
    if cfg.get("provider", {}).get("mode") == "ollama":
        # Leave time for validation and the cover letter on a CPU-only machine.
        settings = cfg.setdefault("pipeline", {})
        settings["max_iterations"] = int(settings.get("ollama_revisions", 0))
    if args.out:
        cfg.setdefault("paths", {})["output_dir"] = args.out
    if args.no_cover_letter:
        cfg.setdefault("pipeline", {})["produce_cover_letter"] = False

    base_path = args.base or cfg.get("paths", {}).get("base_resume")
    if not base_path:
        print("ERROR: no base resume path (config paths.base_resume or --base).", file=sys.stderr)
        return EXIT_INPUT

    try:
        base = _load_base(base_path)
    except (OSError, ValueError) as e:
        print(f"ERROR loading base resume: {e}", file=sys.stderr)
        return EXIT_INPUT

    from app.base_resume import save_json

    try:
        save_json(base, BASE_DIR / "data" / "base_resume.json")
    except OSError as e:
        print(f"WARNING: could not cache parsed base resume: {e}", file=sys.stderr)

    jd_text = _load_jd(args.jd).strip()
    if len(jd_text) < 40:
        print("ERROR: job description looks too short/empty.", file=sys.stderr)
        return EXIT_INPUT

    try:
        client = build_client(cfg)
    except (RuntimeError, ValueError) as e:
        print(f"ERROR initialising LLM client: {e}", file=sys.stderr)
        return EXIT_INPUT

    print("=" * 70)
    print("Resume Tailoring Agent (LangGraph)")
    print("=" * 70)
    print(f"Base resume : {base_path}")
    mode_name = getattr(client, "mode", "live-free")
    if cfg.get("pipeline", {}).get("lite_mode"):
        print(f"Mode        : LITE (1 LLM call) | {mode_name} | {client.model_for('lite')}")
    else:
        print(f"Mode        : FULL (3 LLM calls) | {mode_name} | {client.model_for('bullets')}")
    print(
        "Accounts    : "
        + ", ".join(account["name"] for account in client.accounts)
        + " (free-only, bounded failover)"
    )
    max_calls = getattr(client, "max_calls", None)
    budget_note = f" | max LLM calls {max_calls}" if max_calls else ""
    print(f"Budget      : $0 — no paid models, no paid fallback{budget_note}")
    print(f"JD chars    : {len(jd_text)}")
    print("-" * 70)

    pipeline = Pipeline(cfg, base, client, logger=pipeline_log)
    graph = build_graph(pipeline)

    initial = {
        "jd_text": jd_text,
        "role": args.role,
        "company": args.company,
        "iteration": 0,
        "revision_notes": [],
        "force": args.force,
    }

    try:
        final = graph.invoke(initial)
    except ProviderError as e:
        print(f"\nERROR provider: {e}", file=sys.stderr)
        return EXIT_PROVIDER
    except (RuntimeError, ValueError, KeyError) as e:
        print(f"\nERROR during pipeline run: {e}", file=sys.stderr)
        return EXIT_ERROR

    out = final.get("outputs", {})
    metrics = final.get("final_metrics", {})
    validation = final.get("validation", {})
    score = final.get("score", {})
    hum = final.get("humanize", {})
    outcome = classify_outcome(
        str(final.get("verdict") or ""),
        str(metrics.get("status") or validation.get("status") or ""),
        blocked=bool(metrics.get("blocked")),
        skip=bool(validation.get("skip")),
        low_match=bool(validation.get("low_match")),
    )

    print("\n" + "=" * 70)
    print("DONE")
    print("=" * 70)
    print(f"Role/Company     : {final.get('role','')} @ {final.get('company','')}")
    print(f"Fit verdict      : {final.get('verdict', '')}")
    print(f"Outcome          : {outcome['outcome']} (exit {outcome['exit_code']})")
    print(f"Status           : {metrics.get('status') or validation.get('status')}")
    print(f"Keyword coverage : {metrics.get('keyword_coverage')}% (deterministic, weighted)")
    print(f"Evidence integrity: {metrics.get('evidence_integrity')}%")
    print(f"Unsupported claims: {metrics.get('unsupported_claim_count')}")
    print(f"AI-likeness      : {hum.get('ai_likeness')} (diagnostic only)")
    print(
        "Validation       : "
        f"{validation.get('critical_count', 0)} critical / "
        f"{validation.get('warning_count', 0)} warning"
    )
    print(f"Revisions        : {final.get('iteration', 0)}")
    summary = client.call_summary()
    print(f"LLM calls        : {summary.get('total', 0)} | cost ${summary.get('estimated_cost_usd', 0.0):.2f}")
    degraded = final.get("degraded_roles") or []
    if degraded:
        print(f"Deterministic fallback: {', '.join(degraded)}")
    if score.get("missing"):
        print(f"Missing keywords : {', '.join(score['missing'][:12])}")
    print("-" * 70)
    print(f"Output folder    : {out.get('dir')}")
    print(f"  resume.tex     : {out.get('tex')}")
    print(f"  resume.docx    : {out.get('docx')}")
    print(f"  resume.pdf     : {out.get('pdf') or '(no LaTeX compiler found - open the .tex in Overleaf)'}")
    if out.get("cover_letter"):
        print(f"  cover_letter   : {out['cover_letter'].get('docx')}")
    print(f"  report.json    : {out.get('report')}")
    print(f"  run_manifest   : {out.get('manifest_path')}")
    print("=" * 70)
    print("NOTE: this only prepares materials. Submit the application yourself.")
    return int(outcome["exit_code"])


if __name__ == "__main__":
    raise SystemExit(main())
