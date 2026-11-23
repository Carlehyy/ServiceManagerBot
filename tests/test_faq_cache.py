# -*- coding: utf-8 -*-
"""T03/T20（DD-004 / DTC-302~304）：load_all_kb mtime 缓存测试。

- DTC-302 缓存命中：文件未变连续多次调用，FAQ.md 只读 1 次（read_count == 1）；
- DTC-303 缓存失效：mtime 变化后读到新内容（重读，read_count 递增）；
- DTC-304 首载与文件缺失：首载内容逐字正确；文件缺失返回空串不崩溃；
- 路径切换（重新 init）：换 FAQ 路径不返回旧缓存。
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eabot.mr_review import faq as faq_mod  # noqa: E402


class _CountingPath:
    """包装真实 Path：统计 read_text 调用次数（读点计数），其余语义原样委托。"""

    def __init__(self, path):
        self._p = Path(path)
        self.read_count = 0

    def exists(self):
        return self._p.exists()

    def stat(self):
        return self._p.stat()

    def read_text(self, **kwargs):
        self.read_count += 1
        return self._p.read_text(**kwargs)

    def __str__(self):
        return str(self._p)


class _Env:
    """临时目录环境：FAQ.md / FAQ_pending.md + 计数包装路径 + faq.init 注入。"""

    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="eabot-faq-"))
        self.faq = self.tmp / "FAQ.md"
        self.pending = self.tmp / "FAQ_pending.md"
        self.path = _CountingPath(self.faq)

    def write_faq(self, text: str, *, bump_mtime: float = 0.0):
        self.faq.write_text(text, encoding="utf-8")
        if bump_mtime:
            st = self.faq.stat()
            os.utime(self.faq, (st.st_atime + bump_mtime,
                                st.st_mtime + bump_mtime))

    def init_faq(self):
        faq_mod.init(
            faq_path=self.path, faq_pending_path=self.pending,
            prompts=None, ask_agent=None, answer_timeout=1,
            codeagent="codeagent", run_cmd=None, extract_final_reply=None,
            parse_pending_entries=None, load_review_queue=None,
            save_review_queue=None, format_review_request=None,
            admin_acct="admin", base_dir=self.tmp,
            source_repo="repo", modules_desc="",
            info_redline=lambda chat_key: "", max_reply_len=lambda: 100,
            group_behavior=lambda gid: "")


class TestLoadAllKbCache(unittest.TestCase):
    def setUp(self):
        self.env = _Env()
        # faq 模块为进程级单例装配：earobot import 时已注入真实依赖，
        # 本用例重新 init 会污染全局 → 快照/恢复，保证不破坏其他用例。
        self._saved = {name: getattr(faq_mod, name) for name in (
            "_FAQ_PATH", "_FAQ_PENDING_PATH", "_PROMPTS", "_ASK_AGENT",
            "_ANSWER_TIMEOUT", "_CODEAGENT", "_RUN_CMD", "_EXTRACT_FINAL_REPLY",
            "_PARSE_PENDING_ENTRIES", "_LOAD_REVIEW_QUEUE", "_SAVE_REVIEW_QUEUE",
            "_FORMAT_REVIEW_REQUEST", "_ADMIN_ACCT", "_BASE_DIR", "_SOURCE_REPO",
            "_MODULES_DESC", "_INFO_REDLINE", "_MAX_REPLY_LEN", "_GROUP_BEHAVIOR")}

    def tearDown(self):
        for name, val in self._saved.items():
            setattr(faq_mod, name, val)
        faq_mod._KB_CACHE.update(path=None, mtime=None, text=None)

    def test_cache_hit_reads_once(self):
        """DTC-302：文件未变连续两次调用 → read_count == 1 且两次内容一致。"""
        self.env.write_faq("# FAQ\n\n- A\n")
        self.env.init_faq()
        first = faq_mod.load_all_kb()
        second = faq_mod.load_all_kb()
        self.assertEqual(first, "# FAQ\n\n- A\n")
        self.assertEqual(first, second)
        self.assertEqual(self.env.path.read_count, 1)

    def test_mtime_change_invalidates_cache(self):
        """DTC-303：mtime 变化后缓存失效，读到新内容（read_count 递增）。"""
        self.env.write_faq("# v1\n")
        self.env.init_faq()
        self.assertEqual(faq_mod.load_all_kb(), "# v1\n")
        # 写新内容并显式前移 mtime（避开文件系统时间戳粒度）
        self.env.write_faq("# v2\n", bump_mtime=10.0)
        self.assertEqual(faq_mod.load_all_kb(), "# v2\n")
        self.assertEqual(self.env.path.read_count, 2)
        # 新内容稳定缓存（未再变，不重读）
        self.assertEqual(faq_mod.load_all_kb(), "# v2\n")
        self.assertEqual(self.env.path.read_count, 2)

    def test_missing_file_returns_empty_without_crash(self):
        """DTC-304（缺失）：文件不存在 → 空串、不崩溃、不读。"""
        self.env.init_faq()
        self.assertEqual(faq_mod.load_all_kb(), "")
        self.assertEqual(self.env.path.read_count, 0)

    def test_first_load_returns_exact_content(self):
        """DTC-304（首载）：首载内容逐字正确（首载正确性=读语义不变）。"""
        text = "# 知识库\n\n## 1. 平台\n\n### Q1: 怎么部署？\n\n- **解答**：见 runbook。\n"
        self.env.write_faq(text)
        self.env.init_faq()
        self.assertEqual(faq_mod.load_all_kb(), text)
        self.assertEqual(self.env.path.read_count, 1)

    def test_reinit_new_path_not_stale(self):
        """路径切换：重新 init 到另一份 FAQ 不返回旧缓存内容。"""
        self.env.write_faq("# old\n")
        self.env.init_faq()
        self.assertEqual(faq_mod.load_all_kb(), "# old\n")
        # 换新目录新文件重新装配
        other = _Env()
        other.write_faq("# new\n")
        other.init_faq()
        self.assertEqual(faq_mod.load_all_kb(), "# new\n")


if __name__ == "__main__":
    unittest.main()
