"""Machine-readable run outcome shared by the CLI and the report writer.

The Wellfound integration (or any other caller) should not have to parse the
human-readable summary printed by ``main.py``.  Every completed run gets one of
four outcomes, plus a process exit code that can be consumed by a shell:

===========  ================================================================
Outcome      Meaning
===========  ================================================================
``APPLY``    Fit gate says APPLY; materials are ready for human review.
``STRETCH``  Fit gate says STRETCH (or a forced/lower-confidence run); review.
``SKIP``     Fit gate says SKIP; only the base resume was exported.
``DRAFT``    A completed run whose final validation is blocked.
===========  ================================================================

Execution failures (bad input, provider failure, unexpected exception) never
produce an outcome; they are communicated by the exit codes below.
"""
from __future__ import annotations

# Completed-run outcomes.
OUTCOME_APPLY = "APPLY"
OUTCOME_STRETCH = "STRETCH"
OUTCOME_SKIP = "SKIP"
OUTCOME_DRAFT = "DRAFT"

# Process exit codes.  Keep these stable: external callers branch on them.
EXIT_APPLY = 0
EXIT_ERROR = 1          # unexpected pipeline error (no report produced)
EXIT_INPUT = 2          # invalid input/config/base resume/LLM client
EXIT_SKIP = 3           # completed, not a fit (no tailored materials)
EXIT_PROVIDER = 4       # non-recoverable provider error (no report produced)
EXIT_STRETCH = 5        # completed, needs human judgement
EXIT_DRAFT = 6          # completed, final validation blocked

_EXIT_BY_OUTCOME = {
    OUTCOME_APPLY: EXIT_APPLY,
    OUTCOME_STRETCH: EXIT_STRETCH,
    OUTCOME_SKIP: EXIT_SKIP,
    OUTCOME_DRAFT: EXIT_DRAFT,
}


def exit_code_for(outcome: str) -> int:
    return _EXIT_BY_OUTCOME.get(str(outcome or "").upper(), EXIT_ERROR)


def classify_outcome(
    verdict: str,
    status: str,
    *,
    blocked: bool = False,
    skip: bool = False,
    low_match: bool = False,
) -> dict:
    """Map graph state to ``{outcome, exit_code}``.

    ``skip`` is the explicit ``validation['skip']`` flag set by the final gate.
    A run forced past a SKIP verdict therefore stays a completed ``STRETCH`` run
    instead of being reported as a skipped application.
    """
    text = str(status or "")
    if skip or text.startswith("SKIP"):
        outcome = OUTCOME_SKIP
    elif blocked or text.startswith("DRAFT"):
        outcome = OUTCOME_DRAFT
    elif low_match or text.startswith("LOW MATCH"):
        outcome = OUTCOME_STRETCH
    else:
        value = str(verdict or "").upper()
        if value == OUTCOME_SKIP:
            # Tailoring completed because --force was used; still needs judgement.
            outcome = OUTCOME_STRETCH
        elif value == OUTCOME_STRETCH:
            outcome = OUTCOME_STRETCH
        else:
            outcome = OUTCOME_APPLY
    return {"outcome": outcome, "exit_code": exit_code_for(outcome)}
