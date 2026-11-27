# -*- coding: utf-8 -*-
"""管理 API 鉴权、凭据脱敏、路径约束、PM2 白名单。"""
from __future__ import annotations

import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from aiohttp import test_utils

from eabot import admin_server as adm


class AdminApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self._tmp = TemporaryDirectory()
        root = Path(self._tmp.name)
        (root / "eabot_config").mkdir()
        schema = {
            "properties": {
                "group_ids": {"type": "array", "x-layer": "L1", "x-hot-reload": True},
                "ws_url": {"type": "string", "x-layer": "L0", "x-hot-reload": False},
                "agent_api_key": {"type": "string", "x-layer": "L0", "x-hot-reload": False},
                "bot_display_name": {"type": "string", "x-layer": "L1", "x-hot-reload": True},
            }
        }
        (root / "eabot_config" / "config.schema.json").write_text(json.dumps(schema), encoding="utf-8")
        (root / "eabot_config" / "config.json").write_text(json.dumps({
            "bot_display_name": "服务经理Bot",
            "ws_url": "ws://127.0.0.1:4080",
            "group_ids": ["1"],
            "agent_api_key": "SHOULD-NOT-LEAK",
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        data = root / "data"
        data.mkdir()
        (data / "FAQ.md").write_text("# faq\n", encoding="utf-8")
        (data / "duty.json").write_text(json.dumps({"weeks": []}), encoding="utf-8")
        (data / "tasks.json").write_text(json.dumps({"tasks": []}), encoding="utf-8")
        (root / "prompts").mkdir()
        (root / "prompts" / "qa.md").write_text("hello", encoding="utf-8")
        self.root = root
        adm.init(base_dir=root, token="test-token-aaa", port=4099)
        self.client = test_utils.TestClient(test_utils.TestServer(adm.build_app()))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()
        self._tmp.cleanup()

    def _auth(self):
        return {"Authorization": "Bearer test-token-aaa"}

    async def test_unauthorized(self):
        r = await self.client.get("/api/admin/health")
        self.assertEqual(r.status, 401)
        r = await self.client.get("/api/admin/health", headers={"Authorization": "Bearer wrong"})
        self.assertEqual(r.status, 401)

    async def test_health_ok(self):
        r = await self.client.get("/api/admin/health", headers=self._auth())
        self.assertEqual(r.status, 200)
        data = await r.json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["service"], "eabot-admin")

    async def test_config_redacts_secrets(self):
        r = await self.client.get("/api/admin/config", headers=self._auth())
        self.assertEqual(r.status, 200)
        data = await r.json()
        self.assertEqual(data["values"]["agent_api_key"], {"secret": True, "configured": True})
        self.assertNotIn("SHOULD-NOT-LEAK", json.dumps(data))
        self.assertEqual(data["values"]["bot_display_name"], "服务经理Bot")
        self.assertEqual(data["fields"]["ws_url"]["layer"], "L0")
        self.assertTrue(data["fields"]["group_ids"]["hotReload"])

    async def test_config_put_rejects_secrets(self):
        r = await self.client.put("/api/admin/config", headers=self._auth(),
                                  json={"values": {"agent_api_key": "hack"}})
        self.assertEqual(r.status, 400)
        file_cfg = json.loads((self.root / "eabot_config" / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(file_cfg["agent_api_key"], "SHOULD-NOT-LEAK")

    async def test_config_put_l1_and_l0_flags(self):
        r = await self.client.put("/api/admin/config", headers=self._auth(),
                                  json={"values": {"group_ids": ["a", "b"]}})
        self.assertEqual(r.status, 200)
        data = await r.json()
        self.assertTrue(data["ok"])
        self.assertFalse(data["restartRequired"])
        saved = json.loads((self.root / "eabot_config" / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["group_ids"], ["a", "b"])
        r = await self.client.put("/api/admin/config", headers=self._auth(),
                                  json={"values": {"ws_url": "ws://127.0.0.1:4999"}})
        self.assertEqual(r.status, 200)
        data = await r.json()
        self.assertTrue(data["restartRequired"])
        self.assertIn("ws_url", data["restartKeys"])

    async def test_l2_rejects_traversal(self):
        r = await self.client.get("/api/admin/l2-file", headers=self._auth(),
                                  params={"path": "../eabot_config/config.json"})
        self.assertEqual(r.status, 400)
        r = await self.client.put("/api/admin/l2-file", headers=self._auth(),
                                  json={"path": "eabot_config/config.json", "content": "x"})
        self.assertEqual(r.status, 400)

    async def test_pm2_requires_confirm_and_allowlist(self):
        r = await self.client.post("/api/admin/pm2", headers=self._auth(), json={"action": "restart"})
        self.assertEqual(r.status, 400)
        data = await r.json()
        self.assertIn("confirm", data["error"])
        r = await self.client.post("/api/admin/pm2", headers=self._auth(),
                                   json={"action": "restart", "confirm": True, "name": "dns-watchdog"})
        self.assertEqual(r.status, 400)
        data = await r.json()
        self.assertIn("weitsmbot", data["error"])
        self.assertIn("dns-watchdog", data["error"])


class HelperTests(unittest.TestCase):
    def test_parse_weitsmbot_filters_others(self):
        payload = json.dumps([
            {"name": "dns-watchdog", "pid": 1, "pm2_env": {"status": "online"}, "monit": {}},
            {"name": "weitsmbot", "pid": 99, "pm2_env": {"status": "online", "restart_time": 2, "pm_uptime": 1}, "monit": {"memory": 10}},
            {"name": "paging-collector", "pid": 3, "pm2_env": {"status": "online"}, "monit": {}},
        ])
        info = adm._parse_weitsmbot(payload)
        self.assertIsNotNone(info)
        self.assertEqual(info["name"], "weitsmbot")
        self.assertEqual(info["pid"], 99)

    def test_load_or_create_token_prefers_env(self):
        with TemporaryDirectory() as name:
            token = adm.load_or_create_token(Path(name) / "eabot_config", env={"EABOT_ADMIN_TOKEN": "from-env"})
            self.assertEqual(token, "from-env")
            self.assertFalse((Path(name) / "eabot_config" / "admin_api.token").exists())

    def test_load_or_create_token_writes_file(self):
        with TemporaryDirectory() as name:
            token = adm.load_or_create_token(Path(name) / "eabot_config", env={})
            path = Path(name) / "eabot_config" / "admin_api.token"
            self.assertTrue(path.exists())
            self.assertEqual(path.read_text(encoding="utf-8").strip(), token)
            again = adm.load_or_create_token(Path(name) / "eabot_config", env={})
            self.assertEqual(again, token)


if __name__ == "__main__":
    unittest.main()
