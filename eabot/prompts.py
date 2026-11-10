# -*- coding: utf-8 -*-
"""prompt 文件加载与渲染（设计 4.5）。

阶段一交付加载器本体；15 处 prompt 的实际外置在阶段二完成。
文件格式：Markdown + {{变量}}（语法见 template.py）。
公共片段放 prompts/_shared/，通过 {{> name}} 引用。
"""
from __future__ import annotations

import time
from pathlib import Path

from .template import MissingPromptFile, render

__all__ = ["PromptStore", "MissingPromptFile"]


class PromptStore:
    """prompt 加载器：按 mtime 缓存，文件变更自动重载（热加载基础）。"""

    def __init__(self, base_dir: Path):
        self.base_dir = Path(base_dir)
        self._dir = self.base_dir / "prompts"
        self._cache: dict[str, str] = {}
        self._mtimes: dict[str, float] = {}

    def _load_cached(self, rel: str) -> str:
        p = self._dir / rel
        if not p.exists():
            raise MissingPromptFile(
                f"prompt 文件不存在: {p}（阶段二外置后此文件应存在）")
        mtime = p.stat().st_mtime
        if rel not in self._cache or self._mtimes.get(rel) != mtime:
            self._cache[rel] = p.read_text(encoding="utf-8-sig")
            self._mtimes[rel] = mtime
        return self._cache[rel]

    def raw(self, name: str) -> str:
        """取原始模板文本（不渲染）。name 如 "qa" / "_shared/info-redline"。"""
        rel = name if name.endswith(".md") else f"{name}.md"
        return self._load_cached(rel)

    def get(self, name: str, ctx: dict) -> str:
        """加载并渲染 prompt（{{> partial}} 从 _shared/ 解析）。"""
        tpl = self.raw(name)
        return render(tpl, ctx, partials=self._partials(), name=name)

    def shared(self, name: str, ctx: dict | None = None) -> str:
        """渲染 _shared/ 下的公共片段。"""
        tpl = self.raw(f"_shared/{name}")
        return render(tpl, ctx or {}, partials=self._partials(),
                      name=f"_shared/{name}")

    def _partials(self) -> dict[str, str]:
        """收集 _shared/ 全部片段（按当前 mtime），供 {{> name}} 引用。"""
        out: dict[str, str] = {}
        d = self._dir / "_shared"
        if not d.is_dir():
            return out
        for p in sorted(d.glob("*.md")):
            out[p.stem] = self._load_cached(f"_shared/{p.name}")
        return out
