from __future__ import annotations

from collections.abc import Callable

from .agents.analysis import AnalysisMixin
from .agents.base import LLMClientLike
from .agents.gates import GateMixin
from .agents.letter import LetterMixin
from .agents.output import RenderMixin
from .agents.tailoring import TailoringMixin
from .base_resume import bullet_ids, fact_index

__all__ = ["LLMClientLike", "Pipeline"]


class Pipeline(
    AnalysisMixin,
    TailoringMixin,
    GateMixin,
    LetterMixin,
    RenderMixin,
):
    def __init__(self, cfg: dict, base: dict, client: LLMClientLike, logger: Callable[[str], None] = print):
        self.cfg = cfg
        self.base = base
        self.client = client
        self.pipeline_cfg = cfg.get("pipeline", {})
        self.log = logger
        self.facts = fact_index(base)
        self.allowed_ids = bullet_ids(base)
        self.degraded_roles: list[str] = []
