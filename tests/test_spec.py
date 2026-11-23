"""规格锚点测试（arch-refactor-and-bugfix-audit）。

覆盖 UC004 交付物契约与 ch35 配置键四源一致性的顶层规格断言：
- 问题清单 P-NN 与修复报告 F-NN 一一对应可追溯（UC004 验收标准）
- 5 个 ch35 配置键在 schema 中存在且默认值与文档口径一致（AC-04 关联锚点）

文件名说明：test 前缀满足 unittest 发现模式（test*.py），_spec 后缀标识
规格锚点套件（区别于模块级单测）。
"""

import json
import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _deliverable_dir():
    """治理产物目录：主位置 changes/，工作区副本 docs/changes/ 兜底。"""
    primary = REPO_ROOT / "changes" / "arch-refactor-and-bugfix-audit"
    if (primary / "问题清单.md").exists():
        return primary
    return REPO_ROOT / "docs" / "changes" / "arch-refactor-and-bugfix-audit"


def _issue_entries():
    text = (_deliverable_dir() / "问题清单.md").read_text(encoding="utf-8")
    entries = {}
    for match in re.finditer(r"^### (P-\d+) (.+)$", text, re.MULTILINE):
        pid, title = match.group(1), match.group(2)
        entries[pid] = title.strip().endswith("【已修复】")
    return entries


def _fix_entries():
    text = (_deliverable_dir() / "修复报告.md").read_text(encoding="utf-8")
    entries = {}
    for match in re.finditer(
        r"^### (F-\d+)（对应 ([^）]*)）", text, re.MULTILINE
    ):
        # 一对多写法（如"P-07/P-08"）需展开为全部 P 编号
        entries[match.group(1)] = re.findall(r"P-\d+", match.group(2))
    return entries


class TestDeliverableTraceability(unittest.TestCase):
    """UC004：问题清单与修复报告一一对应可追溯。"""

    def test_issue_list_covers_expected_entries(self):
        issues = _issue_entries()
        self.assertGreaterEqual(len(issues), 16, "问题清单应覆盖 P-01~P-16")

    def test_every_fixed_issue_has_matching_fix_entry(self):
        issues = _issue_entries()
        fixes = _fix_entries()
        fixed = {pid for pid, is_fixed in issues.items() if is_fixed}
        self.assertTrue(fixed, "问题清单应存在已修复项")
        fixed_by_report = {
            pid for refs in fixes.values() for pid in refs
        }
        missing = fixed - fixed_by_report
        self.assertFalse(
            missing,
            f"已修复问题缺少对应修复条目: {sorted(missing)}",
        )

    def test_every_fix_entry_references_existing_issue(self):
        issues = _issue_entries()
        fixes = _fix_entries()
        dangling = {
            pid for refs in fixes.values() for pid in refs
        } - set(issues)
        self.assertFalse(
            dangling,
            f"修复条目引用了不存在的问题编号: {sorted(dangling)}",
        )


class TestCh35ConfigSchemaDefaults(unittest.TestCase):
    """ch35 五个配置键四源一致性锚点（schema 源）。"""

    EXPECTED = {
        "mr_replay_on_startup": True,
        "mr_replay_scan_minutes": 10,
        "mr_replay_max_per_scan": 3,
        "mr_resume_scan_history": False,
        "mr_resume_scan_groups": [],
    }

    def test_ch35_keys_present_with_expected_defaults(self):
        schema = json.loads(
            (REPO_ROOT / "eabot_config" / "config.schema.json").read_text(
                encoding="utf-8"
            )
        )
        props = schema.get("properties", {})
        for key, default in self.EXPECTED.items():
            self.assertIn(key, props, f"schema 缺少 ch35 配置键 {key}")
            self.assertEqual(
                props[key].get("default"),
                default,
                f"{key} 的 schema 默认值应为 {default!r}",
            )


if __name__ == "__main__":
    unittest.main()
