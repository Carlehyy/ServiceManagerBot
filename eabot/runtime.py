# -*- coding: utf-8 -*-
"""RuntimeContext 依赖注入编排层（T14 / DD-002）。

业务域函数签名由「读全局」渐进改为「参数收 context 或显式依赖」；
CFG 全局保留过渡兼容（earobot.py 内标注「禁新引用」），新代码一律经
RuntimeContext.live() 读当前配置快照（不一次性大爆炸切换）。

依赖方向：仅支撑域（eabot.state）；禁止 import earobot（DTC-701/702）。
"""


class RuntimeContext:
    """运行时依赖注入容器（earobot.py 装配点构建，业务域经参数收 context）。

    持有：STATE（经 eabot/state.py 受控访问）、CONFIG_LOADER/_live 配置读取、
    SECRETS、bot 发送句柄（send_group_message / send_reply_with_quote /
    send_emoji_reply）、AGENT、RECORDS_DIR/FAQ 路径。
    """

    def __init__(self, loader=None, fallback=None, secrets=None,
                 state_module=None, sender=None, agent=None, paths=None):
        self._loader = loader
        self._fallback = fallback
        self._secrets = dict(secrets or {})
        self._state = state_module
        self._sender = sender
        self._agent = agent
        self._paths = dict(paths or {})

    # ── 配置读取（与 earobot._live 等价：当前快照优先，装载快照兜底） ──
    def live(self, key, default=None):
        try:
            return self._loader.current.get(key, default)
        except Exception:
            if self._fallback is not None:
                return self._fallback.get(key, default)
            return default

    # ── STATE 受控访问（eabot.state 模块：快照读 STATE / update / persist） ──
    def state(self):
        return self._state

    # ── bot 发送句柄（send_group_message / send_reply_with_quote /
    #    send_emoji_reply；WSBot 实例化后注册） ──
    def sender(self):
        return self._sender

    def register_sender(self, sender) -> None:
        self._sender = sender

    # ── AGENT（codeagent SDK 句柄；main() 构建后注册） ──
    def agent(self):
        return self._agent

    def register_agent(self, agent) -> None:
        self._agent = agent

    # ── 凭据 / 数据路径（RECORDS_DIR、FAQ 系列等） ──
    def secrets(self) -> dict:
        return dict(self._secrets)

    def path(self, key, default=None):
        return self._paths.get(key, default)
