# -*- coding: utf-8 -*-
"""eabot.template 渲染器测试（设计 4.5.1 的测试要求：6 语法 + 嵌套 + 错误）。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.template import (  # noqa: E402
    render, TemplateError, MissingVariable, UnclosedBlock, UnknownPartial)


class TestVar(unittest.TestCase):
    def test_simple(self):
        self.assertEqual(render("你好 {{name}}", {"name": "胡溢洋"}), "你好 胡溢洋")

    def test_missing_raises(self):
        with self.assertRaises(MissingVariable) as cm:
            render("{{nope}}", {})
        self.assertIn("nope", str(cm.exception))

    def test_default_used_when_missing(self):
        self.assertEqual(render("{{oncall|（无排班）}}", {}), "（无排班）")

    def test_default_ignored_when_present(self):
        self.assertEqual(render("{{a|X}}", {"a": "Y"}), "Y")

    def test_none_renders_empty(self):
        self.assertEqual(render("[{{a}}]", {"a": None}), "[]")

    def test_value_containing_pipe(self):
        # 默认值语法只在标签里 split，变量值里的 | 不受影响
        self.assertEqual(render("{{a}}", {"a": "x|y"}), "x|y")

    def test_default_with_pipe_keeps_rest(self):
        # {{a|b|c}} → name=a，default="b|c"（第一个 | 分割）
        self.assertEqual(render("{{a|b|c}}", {}), "b|c")

    def test_tag_spaces_trimmed(self):
        self.assertEqual(render("{{  a  }}", {"a": "v"}), "v")

    def test_int_value(self):
        self.assertEqual(render("{{n}}", {"n": 5}), "5")


class TestIf(unittest.TestCase):
    def test_true(self):
        self.assertEqual(render("{{#if x}}Y{{/if}}", {"x": "s"}), "Y")

    def test_false(self):
        self.assertEqual(render("{{#if x}}Y{{/if}}", {"x": ""}), "")

    def test_falsy_values(self):
        for v in (None, False, "", [], {}, 0):
            self.assertEqual(render("{{#if x}}Y{{/if}}", {"x": v}), "", msg=f"v={v!r}")

    def test_truthy_values(self):
        for v in (True, "s", [1], {"k": 1}, 2):
            self.assertEqual(render("{{#if x}}Y{{/if}}", {"x": v}), "Y", msg=f"v={v!r}")

    def test_missing_var_is_falsy(self):
        # 未提供的变量按假处理（"有图才加提示"语义）
        self.assertEqual(render("{{#if x}}Y{{/if}}", {}), "")

    def test_else_branch(self):
        self.assertEqual(render("{{#if x}}Y{{else}}N{{/if}}", {"x": ""}), "N")
        self.assertEqual(render("{{#if x}}Y{{else}}N{{/if}}", {"x": 1}), "Y")

    def test_nested_if_each(self):
        tpl = "{{#if list}}{{#each list}}[{{.}}]{{/each}}{{else}}空{{/if}}"
        self.assertEqual(render(tpl, {"list": ["a", "b"]}), "[a][b]")
        self.assertEqual(render(tpl, {"list": []}), "空")

    def test_unclosed_if(self):
        with self.assertRaises(UnclosedBlock):
            render("{{#if x}}Y", {})

    def test_unmatched_close(self):
        with self.assertRaises(UnclosedBlock):
            render("Y{{/if}}", {})

    def test_else_outside_if(self):
        with self.assertRaises(UnclosedBlock):
            render("{{else}}", {})

    def test_double_else(self):
        with self.assertRaises(UnclosedBlock):
            render("{{#if x}}1{{else}}2{{else}}3{{/if}}", {"x": 1})


class TestEach(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(render("{{#each ms}}- {{.}}\n{{/each}}",
                                {"ms": ["a", "b"]}), "- a\n- b\n")

    def test_index(self):
        self.assertEqual(render("{{#each ms}}{{@index}}:{{.}} {{/each}}",
                                {"ms": ["x", "y"]}), "0:x 1:y ")

    def test_empty_list(self):
        self.assertEqual(render("前{{#each ms}}- {{.}}{{/each}}后", {"ms": []}), "前后")

    def test_non_list_raises(self):
        with self.assertRaises(TemplateError):
            render("{{#each ms}}{{.}}{{/each}}", {"ms": "abc"})

    def test_dot_outside_loop(self):
        with self.assertRaises(MissingVariable):
            render("{{.}}", {})

    def test_index_outside_loop(self):
        with self.assertRaises(MissingVariable):
            render("{{@index}}", {})

    def test_unclosed_each(self):
        with self.assertRaises(UnclosedBlock):
            render("{{#each ms}}{{.}}", {"ms": [1]})

    def test_object_items(self):
        out = render("{{#each ms}}[{{.}}]{{/each}}", {"ms": [{"k": 1}]})
        self.assertEqual(out, "[{'k': 1}]")


class TestPartial(unittest.TestCase):
    def test_basic(self):
        out = render("A\n{{> red}}\nB", {}, partials={"red": "红线内容"})
        self.assertEqual(out, "A\n红线内容\nB")

    def test_partial_with_vars(self):
        out = render("{{> red}}", {"lv": "严"},
                     partials={"red": "红线[{{lv}}]"})
        self.assertEqual(out, "红线[严]")

    def test_unknown_partial(self):
        with self.assertRaises(UnknownPartial):
            render("{{> nope}}", {})

    def test_recursive_self(self):
        with self.assertRaises(TemplateError):
            render("{{> a}}", {}, partials={"a": "{{> a}}"})

    def test_two_level_ok(self):
        out = render("{{> a}}", {}, partials={"a": "A{{> b}}", "b": "B"})
        self.assertEqual(out, "AB")

    def test_partial_inside_each(self):
        out = render("{{#each ms}}{{> item}}{{/each}}", {"ms": ["x", "y"]},
                     partials={"item": "<{{.}}>"})
        self.assertEqual(out, "<x><y>")


class TestText(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(render("中文 plain 123", {}), "中文 plain 123")

    def test_empty(self):
        self.assertEqual(render("", {}), "")

    def test_lone_braces_preserved(self):
        # reply-formats.json 历史上用单花括号 {q}；渲染器不动它们
        self.assertEqual(render("{q} 和 {a}", {}), "{q} 和 {a}")


if __name__ == "__main__":
    unittest.main()
