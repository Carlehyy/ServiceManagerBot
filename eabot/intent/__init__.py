# -*- coding: utf-8 -*-
"""intent 业务子包（T12 / DD-002，步序⑤）：意图路由域。

子域划分（自 earobot.py 渐进迁移，签名不变/仅显式化隐式全局依赖）：
- classify.py   意图分类（match_command / match_chitchat / classify_intent）
- handlers.py   意图分发 handler 族（handle_* + INTENT_HANDLERS 注册表）
"""
