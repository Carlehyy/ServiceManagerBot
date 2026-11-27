# -*- coding: utf-8 -*-
"""速度优化 P1：review-context 生成器单测（skill 侧脚本）。

skill 脚本不在本仓：从固定本机路径加载，缺失则 skip。
"""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SKILL_SCRIPT = Path(r"C:\Users\h00914276\.cac\skills\mr-reviewer\scripts"
                    r"\1-prepare-data\build_review_context.py")


def _load_builder_cls():
    spec = importlib.util.spec_from_file_location("build_review_context", SKILL_SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.ReviewContextBuilder


@unittest.skipUnless(SKILL_SCRIPT.exists(), "mr-reviewer skill 未安装于本机")
class TestReviewContextBuilder(unittest.TestCase):
    def _make_repo(self, tmp: Path):
        repo = tmp / "repo"
        (repo / "src" / "views").mkdir(parents=True)
        (repo / "src" / "views" / "Foo.vue").write_text(
            "line1\nline2\nline3\n", encoding="utf-8")
        (repo / "src" / "views" / "Bar.vue").write_text(
            "<script>\nimport Foo from './Foo.vue';\n</script>\n", encoding="utf-8")
        return repo

    def _make_coordinator(self, tmp: Path, repo: Path, **over):
        coord = tmp / "mr_coordinator.json"
        data = {
            "mr_info": {"title": "T", "author_name": "A",
                        "source_branch": "s", "target_branch": "d",
                        "web_url": "u", "description": "desc"},
            "diffs": [
                {"new_path": "src/views/Foo.vue", "old_path": "src/views/Foo.vue",
                 "new_file": False, "deleted_file": False, "renamed_file": False,
                 "diff": "@@ -1 +1 @@\n-old\n+new"},
                {"new_path": "src/views/Gone.vue", "old_path": "src/views/Gone.vue",
                 "new_file": False, "deleted_file": True, "renamed_file": False,
                 "diff": ""},
            ],
            "modified_files": ["src/views/Foo.vue", "src/views/Gone.vue"],
            "repository": {"local_path": str(repo)},
        }
        data.update(over)
        coord.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return coord

    def test_full_build(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            repo = self._make_repo(tmp)
            coord = self._make_coordinator(tmp, repo)
            out = _load_builder_cls()(coord).build()
            text = out.read_text(encoding="utf-8")
            self.assertIn("## 1. MR 元信息", text)
            self.assertIn("## 2. 变更内容（diff）", text)
            self.assertIn("## 3. 变更文件全文", text)
            self.assertIn("## 4. 直接引用者", text)
            self.assertIn("line2", text)                       # 文件全文
            self.assertIn("（文件已删除，无全文）", text)          # 删除文件跳过
            self.assertIn("Bar.vue", text)                     # 引用者命中
            self.assertIn("Foo", text)

    def test_file_content_truncated(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            repo = self._make_repo(tmp)
            (repo / "src" / "views" / "Foo.vue").write_text(
                "\n".join(f"L{i}" for i in range(50)), encoding="utf-8")
            coord = self._make_coordinator(tmp, repo)
            out = _load_builder_cls()(coord, max_lines=10).build()
            text = out.read_text(encoding="utf-8")
            self.assertIn("截断至前 10 行", text)
            self.assertIn("L9", text)
            self.assertNotIn("L20", text)

    def test_path_escape_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            repo = self._make_repo(tmp)
            coord = self._make_coordinator(
                tmp, repo,
                diffs=[{"new_path": "../../outside.txt", "old_path": "",
                        "new_file": False, "deleted_file": False,
                        "renamed_file": False, "diff": ""}],
                modified_files=["../../outside.txt"])
            out = _load_builder_cls()(coord).build()
            text = out.read_text(encoding="utf-8")
            self.assertIn("无法读取", text)   # 路径逃逸被拒，不泄露外部文件


if __name__ == "__main__":
    unittest.main()