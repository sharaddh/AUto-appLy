from __future__ import annotations

from langgraph.graph import END, START, StateGraph

from .nodes import Pipeline
from .state import ApplicantState


def _skip_fit(state: dict) -> bool:
    gate = state.get("fit_gate") or {}
    return gate.get("verdict") == "SKIP" and not state.get("force")


def build_graph(pipeline: Pipeline):
    g = StateGraph(ApplicantState)

    if pipeline.cfg.get("pipeline", {}).get("lite_mode"):
        g.add_node("lite_analyze", pipeline.lite_analyze)
        g.add_node("sanitize", pipeline.sanitize)
        g.add_node("final_validate", pipeline.final_validate_node)
        g.add_node("render", pipeline.render)
        g.add_edge(START, "lite_analyze")
        g.add_edge("lite_analyze", "sanitize")
        g.add_edge("sanitize", "final_validate")
        g.add_edge("final_validate", "render")
        g.add_edge("render", END)
        return g.compile()

    g.add_node("jd_analyst", pipeline.jd_analyst)
    g.add_node("matcher", pipeline.matcher)
    g.add_node("fit_gate", pipeline.fit_gate)
    g.add_node("strategist", pipeline.strategist)
    g.add_node("summary_writer", pipeline.summary_writer)
    g.add_node("bullet_rewriter", pipeline.bullet_rewriter)
    g.add_node("score", pipeline.score)
    g.add_node("ats", pipeline.ats)
    g.add_node("humanize", pipeline.humanize)
    g.add_node("verify", pipeline.verify)
    g.add_node("decide", pipeline.decide)
    g.add_node("sanitize", pipeline.sanitize)
    g.add_node("final_validate", pipeline.final_validate_node)
    g.add_node("cover_letter", pipeline.cover_letter)
    g.add_node("render", pipeline.render)

    g.add_edge(START, "jd_analyst")
    g.add_edge("jd_analyst", "matcher")
    g.add_edge("matcher", "fit_gate")
    g.add_conditional_edges(
        "fit_gate",
        lambda s: "sanitize" if _skip_fit(s) else "strategist",
        {"sanitize": "sanitize", "strategist": "strategist"},
    )
    g.add_edge("strategist", "summary_writer")
    g.add_edge("summary_writer", "bullet_rewriter")
    g.add_edge("bullet_rewriter", "score")
    g.add_edge("score", "ats")
    g.add_edge("ats", "humanize")
    g.add_edge("humanize", "verify")
    g.add_edge("verify", "decide")

    g.add_conditional_edges(
        "decide",
        lambda s: "strategist" if s.get("should_revise") else "sanitize",
        {"strategist": "strategist", "sanitize": "sanitize"},
    )
    g.add_edge("sanitize", "final_validate")
    g.add_conditional_edges(
        "final_validate",
        lambda s: "render" if s.get("blocked") or _skip_fit(s) else "cover_letter",
        {"render": "render", "cover_letter": "cover_letter"},
    )
    g.add_edge("cover_letter", "render")
    g.add_edge("render", END)

    return g.compile()
