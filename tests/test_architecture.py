# -*- coding: utf-8 -*-
"""T01（DD-002/DD-101）：架构约束断言——Green 锚点固化。

- DTC-701：eabot/**/*.py 全部 import（AST 遍历，含函数体内延迟 import）
  不得引入 earobot（eabot 禁反向依赖 entry）；
- DTC-702：eabot 包内模块 import 图无环（DFS 检测）。
"""
import ast
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / "eabot"


def _py_files():
    return sorted(PKG.rglob("*.py"))


def _module_name(p: Path) -> str:
    rel = p.relative_to(ROOT)
    parts = list(rel.with_suffix("").parts)
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def _iter_imports(tree):
    """遍历 AST 全部 Import/ImportFrom 节点（含函数体内延迟 import）。

    产出 (lineno, level, module_prefix)：module_prefix 为 import 目标的
    顶层模块名（Import）或被 import 的模块路径（ImportFrom，含相对层级）。
    """
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield node.lineno, 0, alias.name
        elif isinstance(node, ast.ImportFrom):
            yield node.lineno, node.level, node.module or ""
            for alias in node.names:
                # from X import Y：Y 可能是子模块（如 from eabot.mr_review import faq）
                if node.module:
                    yield node.lineno, node.level, f"{node.module}.{alias.name}"
                else:
                    yield node.lineno, node.level, alias.name


def _resolve_internal_targets(module: str, cur: str, nodes: set) -> set:
    """把 import 目标解析为 eabot 包内模块名集合（外部目标解析为空）。"""
    targets = set()
    # 绝对 import：eabot / eabot.x.y 前缀的全部包内前缀
    if module.startswith("eabot"):
        parts = module.split(".")
        for i in range(1, len(parts) + 1):
            cand = ".".join(parts[:i])
            if cand in nodes and cand != cur:
                targets.add(cand)
    return targets


class TestNoReverseDependency(unittest.TestCase):
    """DTC-701：eabot 包（含子包）任何位置不得 import earobot。"""

    def test_eabot_never_imports_earobot(self):
        violations = []
        for p in _py_files():
            tree = ast.parse(p.read_text(encoding="utf-8", errors="replace"))
            for lineno, level, name in _iter_imports(tree):
                if name.split(".")[0] == "earobot":
                    violations.append(
                        f"{p.relative_to(ROOT)}:{lineno} import {name}")
        self.assertEqual(
            violations, [],
            "eabot 禁 import earobot（DTC-701）")


class TestImportGraphAcyclic(unittest.TestCase):
    """DTC-702：eabot 包内 import 图无环（DFS 检测）。"""

    def _graph(self):
        nodes = {_module_name(p) for p in _py_files()}
        edges = {}
        for p in _py_files():
            cur = _module_name(p)
            targets = set()
            tree = ast.parse(p.read_text(encoding="utf-8", errors="replace"))
            for _lineno, level, name in _iter_imports(tree):
                if level == 0:
                    targets |= _resolve_internal_targets(name, cur, nodes)
                else:
                    # 相对 import（. / ..）：按层级回退后解析
                    base = cur.split(".")
                    if base[-1] == "__init__" or p.name != "__init__.py":
                        base = base[:-1]
                    # level=1 → 当前包；level=2 → 上一级包
                    base = base[: len(base) - (level - 1)]
                    full = ".".join(base + name.split(".")) if name else ".".join(base)
                    targets |= _resolve_internal_targets(full, cur, nodes)
            edges[cur] = sorted(targets - {cur})
        return nodes, edges

    def test_import_graph_has_no_cycle(self):
        nodes, edges = self._graph()
        # 三色标记 DFS：遇到“访问中”（灰色）节点即存在环
        WHITE, GRAY, BLACK = 0, 1, 2
        color = {n: WHITE for n in nodes}
        for start in sorted(nodes):
            if color[start] != WHITE:
                continue
            stack = [(start, iter(edges[start]))]
            color[start] = GRAY
            while stack:
                node, it = stack[-1]
                advanced = False
                for nxt in it:
                    if color[nxt] == GRAY:
                        self.fail(
                            "eabot 包内 import 图存在环"
                            f"（到达 {node} → {nxt}）（DTC-702）")
                    if color[nxt] == WHITE:
                        color[nxt] = GRAY
                        stack.append((nxt, iter(edges[nxt])))
                        advanced = True
                        break
                if not advanced:
                    color[node] = BLACK
                    stack.pop()


if __name__ == "__main__":
    unittest.main()
