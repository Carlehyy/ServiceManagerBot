# -*- coding: utf-8 -*-
"""eabot.prompts PromptStore 测试：加载/渲染/mtime 重载/partials。"""
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.prompts import PromptStore  # noqa: E402
from eabot.template import MissingPromptFile, MissingVariable  # noqa: E402


class _Env:
    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="eabot-prompt-"))
        (self.tmp / "prompts" / "_shared").mkdir(parents=True)

    def write(self, rel: str, text: str):
        p = self.tmp / "prompts" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")


class TestPromptStore(unittest.TestCase):
    def setUp(self):
        self.env = _Env()
        self.store = PromptStore(self.env.tmp)

    def test_missing_file_raises(self):
        with self.assertRaises(MissingPromptFile):
            self.store.raw("qa")

    def test_get_renders_vars(self):
        self.env.write("qa.md", "你好 {{who}}，问题：{{q}}")
        out = self.store.get("qa", {"who": "胡溢洋", "q": "MR?"})
        self.assertEqual(out, "你好 胡溢洋，问题：MR?")

    def test_missing_var_raises(self):
        self.env.write("qa.md", "{{missing_var}}")
        with self.assertRaises(MissingVariable):
            self.store.get("qa", {})

    def test_partial_from_shared(self):
        self.env.write("qa.md", "开头\n{{> redline}}\n结尾")
        self.env.write("_shared/redline.md", "【红线】{{level}}")
        out = self.store.get("qa", {"level": "严格"})
        self.assertEqual(out, "开头\n【红线】严格\n结尾")

    def test_shared_direct(self):
        self.env.write("_shared/redline.md", "红线内容")
        self.assertEqual(self.store.shared("redline"), "红线内容")

    def test_mtime_reload(self):
        self.env.write("qa.md", "版本A {{x}}")
        self.assertEqual(self.store.get("qa", {"x": 1}), "版本A 1")
        time.sleep(0.02)
        self.env.write("qa.md", "版本B {{x}}")
        self.assertEqual(self.store.get("qa", {"x": 1}), "版本B 1")

    def test_condition_and_loop(self):
        self.env.write("qa.md",
                       "{{#if has_img}}[图]{{/if}}\n"
                       "{{#each mods}}- {{.}}({{@index}})\n{{/each}}")
        out = self.store.get("qa", {"has_img": True, "mods": ["a", "b"]})
        self.assertIn("[图]", out)
        self.assertIn("- a(0)", out)
        self.assertIn("- b(1)", out)
        out2 = self.store.get("qa", {"has_img": "", "mods": []})
        self.assertNotIn("[图]", out2)
        self.assertNotIn("- a", out2)


if __name__ == "__main__":
    unittest.main()
