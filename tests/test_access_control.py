# -*- coding: utf-8 -*-
"""来源访问控制矩阵：群必须登记；人员空白名单放行除黑名单外；群权限不等于私聊权限。"""
from __future__ import annotations

import unittest

from eabot.access_control import (
    ALLOW, DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT,
    apply_global_block, effective_group_whitelist, evaluate_inbound,
    find_list_conflicts, validate_acl_values,
)

ADMIN = "h00914276"
TEAM = "t00100001"
OTHER = "z00804913"
GID = "490481024"
GID2 = "716089821474505176"


def ev(**kw):
    base = dict(
        is_private=False, sender=TEAM, group_id=GID, admin_acct=ADMIN,
        dm_whitelist=(), dm_blacklist=(),
        group_whitelist=(GID,), group_blacklist=(),
        group_ids_legacy=(),
        member_whitelist_map={}, member_blacklist_map={},
    )
    base.update(kw)
    return evaluate_inbound(**base)


class TestGroupAllowlist(unittest.TestCase):
    def test_empty_group_whitelist_denies_all_groups_silently(self):
        self.assertEqual(effective_group_whitelist([], []), frozenset())
        self.assertEqual(ev(group_whitelist=(), group_ids_legacy=()), DENY_SILENT)
        self.assertEqual(ev(group_whitelist=(), group_ids_legacy=(), sender=OTHER), DENY_SILENT)

    def test_legacy_group_ids_union(self):
        self.assertEqual(
            effective_group_whitelist([], [GID]), frozenset({GID}))
        self.assertEqual(ev(group_whitelist=(), group_ids_legacy=(GID,)), ALLOW)

    def test_unregistered_and_blacklisted_groups_are_silent(self):
        self.assertEqual(ev(group_id=GID2), DENY_SILENT)
        self.assertEqual(ev(group_blacklist=(GID,)), DENY_SILENT)

    def test_dirty_group_both_lists_blacklist_wins(self):
        self.assertEqual(ev(group_whitelist=(GID,), group_blacklist=(GID,)), DENY_SILENT)


class TestPeopleLists(unittest.TestCase):
    def test_empty_dm_whitelist_allows_except_blacklist(self):
        self.assertEqual(ev(is_private=True, group_id="", dm_whitelist=()), ALLOW)
        self.assertEqual(
            ev(is_private=True, group_id="", sender=OTHER, dm_blacklist=(OTHER,)),
            DENY_NO_PERM)

    def test_dm_whitelist_nonempty(self):
        self.assertEqual(
            ev(is_private=True, group_id="", sender=TEAM, dm_whitelist=(TEAM,)),
            ALLOW)
        self.assertEqual(
            ev(is_private=True, group_id="", sender=OTHER, dm_whitelist=(TEAM,)),
            DENY_NO_PERM)

    def test_empty_member_whitelist_allows_except_blacklist_in_allowed_group(self):
        self.assertEqual(ev(sender=OTHER, member_whitelist_map={}), ALLOW)
        self.assertEqual(
            ev(sender=OTHER, member_blacklist_map={GID: [OTHER]}),
            DENY_NO_PERM)

    def test_member_whitelist_nonempty(self):
        self.assertEqual(
            ev(sender=TEAM, member_whitelist_map={GID: [TEAM]}), ALLOW)
        self.assertEqual(
            ev(sender=OTHER, member_whitelist_map={GID: [TEAM]}), DENY_NO_PERM)

    def test_group_permission_does_not_grant_dm(self):
        # 人在已允许群里，但私聊白名单不含他
        self.assertEqual(ev(sender=TEAM, group_whitelist=(GID,)), ALLOW)
        self.assertEqual(
            ev(is_private=True, group_id="", sender=TEAM, dm_whitelist=(ADMIN,)),
            DENY_NO_PERM)

    def test_dm_permission_does_not_grant_group(self):
        self.assertEqual(
            ev(is_private=True, group_id="", sender=OTHER, dm_whitelist=()),
            ALLOW)
        self.assertEqual(
            ev(is_private=False, sender=OTHER, group_whitelist=(),
               dm_whitelist=(OTHER,)),
            DENY_SILENT)

    def test_admin_bypass_including_unregistered_group(self):
        self.assertEqual(ev(sender=ADMIN, group_whitelist=()), ALLOW)
        self.assertEqual(
            ev(is_private=True, group_id="", sender=ADMIN,
               dm_whitelist=(TEAM,), dm_blacklist=(ADMIN,)),
            ALLOW)

    def test_case_insensitive(self):
        self.assertEqual(
            ev(sender="  T00100001 ", group_whitelist=["490481024"]), ALLOW)
        self.assertEqual(
            ev(is_private=True, group_id="", sender="Z00804913",
               dm_blacklist=["  z00804913  "]),
            DENY_NO_PERM)

    def test_deny_text(self):
        self.assertEqual(DENY_NO_PERM_TEXT, "没有权限")


class TestValidateAndBlock(unittest.TestCase):
    def test_save_rejects_same_object_on_both_lists(self):
        errs = validate_acl_values({
            "dm_whitelist": ["U1"], "dm_blacklist": ["u1"],
        })
        self.assertTrue(any("私聊" in e for e in errs))
        errs = validate_acl_values({
            "group_whitelist": [GID], "group_blacklist": [GID],
        })
        self.assertTrue(any("群名单" in e for e in errs))
        errs = validate_acl_values({
            "group_member_whitelist": {GID: [TEAM]},
            "group_member_blacklist": {GID: ["T00100001"]},
        })
        self.assertTrue(any("群内人员" in e for e in errs))

    def test_no_conflict_ok(self):
        self.assertEqual(validate_acl_values({
            "dm_whitelist": [TEAM], "dm_blacklist": [OTHER],
            "group_whitelist": [GID], "group_blacklist": [GID2],
        }), [])

    def test_find_list_conflicts(self):
        self.assertEqual(find_list_conflicts(["A"], ["a"]), ["a"])

    def test_apply_global_block(self):
        dm, mapping = apply_global_block(
            "Z1", dm_blacklist=["x"], member_blacklist_map={GID: ["y"]},
            group_ids=[GID2])
        self.assertIn("z1", dm)
        self.assertIn("z1", mapping[GID])
        self.assertIn("z1", mapping[GID2])


if __name__ == "__main__":
    unittest.main()
