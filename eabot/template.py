# -*- coding: utf-8 -*-
"""模板渲染器（设计 4.5.1）：6 种语法，零第三方依赖，无表达式求值。

语法集：
  {{var}}                        变量插值（缺失抛 MissingVariable）
  {{var|default}}                带兜底值的插值
  {{#if var}}...{{/if}}          真值判断（空串/空列表/None/False/0 为假）
  {{#if var}}...{{else}}...{{/if}}  二分支
  {{#each items}}...{{/each}}    列表循环（{{.}} 当前项，{{@index}} 序号）
  {{> name}}                     嵌套引用 partials 片段

安全约束：渲染器只做"变量查找 + 真值判断"，不实现任何表达式求值，
杜绝 prompt/模板文件被篡改后执行逻辑的风险。
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

__all__ = [
    "render", "TemplateError", "MissingVariable", "UnclosedBlock",
    "UnknownPartial", "MissingPromptFile",
]


class TemplateError(Exception):
    """模板语法/渲染错误基类。"""


class MissingVariable(TemplateError):
    """{{var}} 引用的变量在上下文中不存在。"""


class UnclosedBlock(TemplateError):
    """{{#if}}/{{#each}} 块未闭合或多余闭合。"""


class UnknownPartial(TemplateError):
    """{{> name}} 引用的 partial 不存在。"""


class MissingPromptFile(TemplateError):
    """prompt 文件不存在（prompts.py 用）。"""


# ── AST 节点 ──────────────────────────────────────────────

@dataclass
class _Text:
    s: str


@dataclass
class _Var:
    name: str
    default: str | None = None


@dataclass
class _If:
    var: str
    then: list = field(default_factory=list)
    else_: list = field(default_factory=list)


@dataclass
class _Each:
    var: str
    body: list = field(default_factory=list)


@dataclass
class _Partial:
    name: str


# ── 词法 + 语法分析 ───────────────────────────────────────

_TOKEN_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
_MAX_PARTIAL_DEPTH = 32  # {{> a}} → a 里再 {{> b}} 的递归上限，防死循环


def _parse(src: str) -> list:
    """词法切分 + 递归下降建 AST（实际实现见 _parse2）。"""
    return _parse2(src)


def _parse2(src: str) -> list:
    """实际使用的解析器：单遍扫描 + 显式块栈（支持 else 二分支）。"""
    nodes: list = []
    # 栈元素：(kind, ast节点)。容器由 kind 决定：if 的 then/else_，each 的 body
    stack: list[tuple[str, Any]] = []
    containers: list[list] = []  # 与 stack 平行：当前写入容器
    cur_container: list = nodes
    pos = 0
    for m in _TOKEN_RE.finditer(src):
        if m.start() > pos:
            cur_container.append(_Text(src[pos:m.start()]))
        pos = m.end()
        tag = m.group(1)
        if tag.startswith("#if "):
            node = _If(var=tag[4:].strip())
            cur_container.append(node)
            stack.append(("if", node))
            containers.append(cur_container)
            cur_container = node.then
        elif tag == "else":
            if not stack or stack[-1][0] != "if":
                raise UnclosedBlock("{{else}} 出现在 {{#if}} 块之外")
            node = stack[-1][1]
            # if 的 else 分支只允许一次
            if getattr(node, "_else_seen", False):
                raise UnclosedBlock("{{#if}} 块中出现多个 {{else}}")
            node._else_seen = True  # type: ignore[attr-defined]
            cur_container = node.else_
        elif tag == "/if":
            if not stack or stack[-1][0] != "if":
                raise UnclosedBlock("{{/if}} 无对应 {{#if}}")
            stack.pop()
            cur_container = containers.pop()
        elif tag.startswith("#each "):
            node = _Each(var=tag[6:].strip())
            cur_container.append(node)
            stack.append(("each", node))
            containers.append(cur_container)
            cur_container = node.body
        elif tag == "/each":
            if not stack or stack[-1][0] != "each":
                raise UnclosedBlock("{{/each}} 无对应 {{#each}}")
            stack.pop()
            cur_container = containers.pop()
        elif tag.startswith(">"):
            cur_container.append(_Partial(name=tag[1:].strip()))
        else:
            if "|" in tag:
                name, default = tag.split("|", 1)
                cur_container.append(_Var(name=name.strip(), default=default.strip()))
            else:
                cur_container.append(_Var(name=tag))
    if pos < len(src):
        cur_container.append(_Text(src[pos:]))
    if stack:
        raise UnclosedBlock(f"块未闭合: {{#{stack[-1][0]}}}")
    return nodes


# ── 渲染 ──────────────────────────────────────────────────

def _lookup(ctx_stack: list[dict], name: str, template_name: str) -> Any:
    # 循环上下文特殊变量
    for frame in reversed(ctx_stack):
        if name in frame:
            return frame[name]
    raise MissingVariable(
        f"模板 {template_name!r} 引用了未提供的变量 {{{{{name}}}}}")


def _render_nodes(nodes: list, ctx_stack: list[dict], partials: dict[str, str] | None,
                  template_name: str, depth: int, out: list[str]) -> None:
    for node in nodes:
        if isinstance(node, _Text):
            out.append(node.s)
        elif isinstance(node, _Var):
            if node.name == ".":
                if len(ctx_stack) < 2 or "." not in ctx_stack[-1]:
                    raise MissingVariable(
                        f"模板 {template_name!r} 中 {{{{.}}}} 出现在循环之外")
                out.append(_to_str(ctx_stack[-1]["."]))
            elif node.name == "@index":
                if len(ctx_stack) < 2 or "@index" not in ctx_stack[-1]:
                    raise MissingVariable(
                        f"模板 {template_name!r} 中 {{{{@index}}}} 出现在循环之外")
                out.append(str(ctx_stack[-1]["@index"]))
            else:
                try:
                    v = _lookup(ctx_stack, node.name, template_name)
                except MissingVariable:
                    if node.default is not None:
                        v = node.default
                    else:
                        raise
                out.append(_to_str(v))
        elif isinstance(node, _If):
            try:
                cond = _lookup(ctx_stack, node.var, template_name)
            except MissingVariable:
                cond = False  # 未提供的变量按假处理（与"有图才加提示"语义一致）
            branch = node.then if cond else node.else_
            _render_nodes(branch, ctx_stack, partials, template_name, depth, out)
        elif isinstance(node, _Each):
            items = _lookup(ctx_stack, node.var, template_name)
            if not isinstance(items, (list, tuple)):
                raise TemplateError(
                    f"模板 {template_name!r} 中 {{{{#{node.var}}}}} 不是列表: {type(items).__name__}")
            for i, item in enumerate(items):
                ctx_stack.append({".": item, "@index": i})
                _render_nodes(node.body, ctx_stack, partials, template_name, depth, out)
                ctx_stack.pop()
        elif isinstance(node, _Partial):
            if partials is None or node.name not in partials:
                raise UnknownPartial(
                    f"模板 {template_name!r} 引用的片段不存在: {{{{{'> ' + node.name}}}}}")
            if depth >= _MAX_PARTIAL_DEPTH:
                raise TemplateError(
                    f"partial 嵌套超过 {_MAX_PARTIAL_DEPTH} 层（疑似循环引用）: {node.name}")
            sub = _parse2(partials[node.name])
            _render_nodes(sub, ctx_stack, partials, node.name, depth + 1, out)


def _to_str(v: Any) -> str:
    if v is None:
        return ""
    return str(v)


def render(template: str, ctx: dict, *,
           partials: dict[str, str] | None = None,
           name: str = "<inline>") -> str:
    """渲染模板。ctx 提供变量；partials 提供 {{> name}} 片段。

    MissingVariable fail-fast；块未闭合/未知 partial 抛对应错误。
    """
    nodes = _parse2(template)
    out: list[str] = []
    _render_nodes(nodes, [dict(ctx)], partials, name, 0, out)
    return "".join(out)


def load_json_tpl(templates_dir, name: str):
    """模板 JSON 加载（T16-E6b 自 earobot.py 原位搬迁）：损坏时打印并返回空 dict。"""
    p = Path(templates_dir) / name
    try:
        return json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception as e:
        print(f"[模板] ⚠️ {p} 加载失败: {e}")
        return {}
