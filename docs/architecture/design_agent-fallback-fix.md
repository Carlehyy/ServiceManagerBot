# 详细设计：agent 传输失败分级降级修复（agent-fallback-fix）

> 状态：**已实施**（v1.1，2026-11-13；v1.0 评审通过，4 项决议见文末「评审记录」）
> 背景事件：2026-11-12 18:30~18:32，bot 连续 3 条提问统一回兜底文案"抱歉，这个问题处理超时或未能生成回答"，每条耗时恒定 ~17-18s；`/help` 正常。当晚重启 bot（换新 serve）后同样提问立即恢复。根因定位报告见会话记录，本设计针对暴露出的 4 个缺陷给出修复方案。

---

## 方案概述

**问题本质**：`SdkAgent`（常驻 serve 后端）在 serve 死亡/僵死后，两条调用路径行为不对称，导致"能路由、不能答疑"：

| 调用方 | 失败路径 | 结果 |
|---|---|---|
| `classify_intent` → `ask_once` | `_create_session` HTTP 失败 → 返回 `""` → `session_create_failed`（`accepted=False`） | ✅ FallbackAgent 正确降级 `-p`，路由成功 |
| `answer_question` → `ask` | 命中内存缓存的 session id（`_sessions` 字典不知道 serve 已死）→ `_prompt` 在流已断/连接失败时失败 | ❌ 被判 `stream_lost` / `transport_uncertain`，**不降级** → 空串 → 兜底文案 |

不降级的两个分支，注释理由都是"请求可能已在服务端跑起来，重发会造成重复副作用"（`agent_client.py:1287-1291`、`:1310-1312`）。这个保守原则本身正确，但它**没有区分"请求已发出"和"请求根本没发出去"**——对后者，降级是安全的。

**修复策略：把"传输失败"按『证据是否证明请求未受理』分为三级**，只对"可证明未受理"的级别开放降级：

| 级别 | 判定 | 新错误标签 | 降级策略 |
|---|---|---|---|
| A. 请求从未发出 | 流已断的 pre-check 命中；连接阶段失败（ConnectError/ConnectTimeout，TCP 层未送达） | `stream_down` / `connect_failed` | **允许降级 -p** |
| B. 已发出、结果未知 | 读超时、连接重置、202 响应解析失败、在途被断流唤醒 | `transport_uncertain` / `stream_lost` | 维持现状：不降级 |
| C. 明确已受理 | 服务端返回非 404 错误、事件流已开始 | （现有各标签） | 维持现状：不降级 |

级别 A 的证据边界：`httpx.ConnectError`（连接被拒）与 `httpx.ConnectTimeout`（连接超时）发生在 **TCP 握手阶段**，请求体尚未写 socket，服务端不可能受理。其余异常（ReadTimeout/RemoteProtocolError/协议错误）都发生在请求已发送之后，一律保守。

**实现要点**：
1. `_prompt` 的异常处理按异常类型分级（改 ~10 行）；
2. `_prompt` 开头的流状态 pre-check 拆出新标签 `stream_down`（与"在途被断流唤醒"的 `stream_lost` 区分，改 ~5 行）；
3. `FallbackAgent._retry_on_fallback` 把 A 级标签加入可降级白名单（改 ~2 行）；
4. `earobot._safe_handle` 打印完整 traceback（改 3 行）；
5. 失败日志补打 `error_detail`（改 1 行）。
6. 不新增任何配置项（降级开关复用既有 `agent_fallback_to_print`）。

---

## 背景与根因（证据链摘要）

### 事故还原（2026-11-12 18:30~18:32）

```
提问 ──5s──> SDK _create_session 连接超时(5s, httpx connect=5.0)
       ──> session_create_failed → 降级 -p 路由（~5s，成功, finish_reason=stop）
       ──> ask: 缓存 sid → _prompt
             ├─ 流已断？→ stream_lost（不降级）   ← 本次走的分支之一
             └─ POST 异常？→ transport_uncertain（不降级）  ← 或此分支
       ──> "" → 兜底文案（总计 ~17-18s）
```

debug 证据：`~/.cac/debug/2026-11-12_*.txt` 中每次提问只有一个**路由**会话（`[USER INPUT] 你是意图分类器…`，`finish_reason=stop`），**没有任何答疑会话文件**——答疑的 `-p` 进程从未被拉起，证明失败发生在 SDK 侧且未降级。

### 涉及缺陷清单

| # | 位置 | 缺陷 | 本次修复 |
|---|---|---|---|
| 1 | `agent_client.py:1019-1022` `_prompt` | POST 阶段**所有**异常一律 `accepted=True` + `transport_uncertain`——连接失败（未发出）也按已受理 | ✅ Fix 1 |
| 2 | `agent_client.py:999-1001` + `:1310-1312` | pre-check `stream_lost` 与"在途被断流唤醒"共用同一标签，降级层无法区分 | ✅ Fix 1b |
| 3 | `agent_client.py:627` | httpx connect 超时 5s——serve 死亡时每次调用都烧 5s，且重连线程的 connect 失败同样烧 5s | ✅ Fix 2（顺带） |
| 4 | `earobot.py:3022-3023` `_safe_handle` | 异常只打 `{type(e).__name__}: {e}`，无 traceback——本次定位被迫靠 SDK debug 文件侧写 | ✅ Fix 4 |

---

## 实现逻辑设计

### 修改后的失败分级流程

```
SdkAgent.ask / ask_once
  └─ gate.run → _once
       ├─ _get_session(chat_key)
       │     ├─ 内存缓存命中（serve 死后仍命中！）────────────┐
       │     └─ 未命中 → _create_session                      │
       │           └─ HTTP 失败 → "" → session_create_failed ─┤
       │                                    (accepted=False)   │
       └─ _prompt(sid, prompt, timeout)                       │
             ① pre-check: not _stream_alive                   │
             │    → error="stream_down", accepted=False ──────┤  ← 新标签（原 stream_lost）
             ② POST sync_detailed                             │
             │    ├─ httpx.ConnectError/ConnectTimeout         │
             │    │    → error="connect_failed" ───────────────┤  ← 新标签
             │    │      accepted=False（请求未出 TCP 层）      │
             │    └─ 其他异常（ReadTimeout 等）                 │
             │         → transport_uncertain ──────────────────┤  ← 维持保守
             │           accepted=True                         │
             ③ HTTP 202 正常 → accepted=True → 等事件 ─────────┤
                  （断流唤醒 → stream_lost，维持保守）──────────┤
                                                                ▼
FallbackAgent._retry_on_fallback
  ├─ ok=True → 返回
  ├─ accepted=True → 不降级（防重复副作用）
  ├─ error ∈ {queue_timeout, session_busy, agent_not_ready,
  │            stream_lost, closed} → 不降级（维持现状）
  ├─ error ∈ {session_create_failed, http_404,               ← 维持现状
  │            stream_down, connect_failed}                  ← 新增白名单
  │    → 降级 PrintAgent（-p 复用同一会话，不丢上下文）
  └─ 其他 → 不降级
```

### Fix 1：`_prompt` 异常分级（agent_client.py:1013-1026）

```python
# 原（:1013-1026）：
try:
    r = session_prompt_async.sync_detailed(...)
except Exception as e:
    slot["accepted"] = True
    slot["error"] = "transport_uncertain"
    ...

# 改为：
try:
    r = session_prompt_async.sync_detailed(...)
except Exception as e:
    # ConnectError/ConnectTimeout 发生在 TCP 握手阶段，请求体尚未写出，
    # 服务端不可能已受理——这是"可证明未受理"，允许降级。
    # ReadTimeout/RemoteProtocolError 等发生在请求已发送之后，维持保守。
    if _is_connect_phase_error(e):
        slot["accepted"] = False
        slot["error"] = "connect_failed"
    else:
        slot["accepted"] = True
        slot["error"] = "transport_uncertain"
    slot["error_detail"] = f"{type(e).__name__}: {e}"[:300]
    ...（清 waiters/results 不变）
    return slot
```

新增模块级判定函数（放在错误分类区，`_classify_error` 旁；评审点 1 定案为**方式 C·守卫式 isinstance**）：

```python
# 连接阶段异常（请求体尚未写出 socket，服务端不可能已受理）：
# 守卫式 isinstance——httpx 可用则用其精确语义；不可用则空元组永不匹配，
# 一切按 transport_uncertain 保守处理（失效方向安全）。
# 注意：httpx.ConnectTimeout 并非 ConnectError 的子类（本机实测 MRO：
# ConnectTimeout → TimeoutException → TransportError），两者须显式并列。
try:  # pragma: no cover - 分支取决于环境是否装了 httpx
    import httpx as _httpx

    _CONNECT_PHASE_ERRORS = (_httpx.ConnectError, _httpx.ConnectTimeout)
except Exception:
    _CONNECT_PHASE_ERRORS = ()


def _is_connect_phase_error(e: Exception) -> bool:
    """异常是否发生在连接阶段（请求未发出，降级 -p 重发安全）。

    ReadTimeout/RemoteProtocolError 等发生在请求已发出之后，不在名单内，
    仍按 transport_uncertain 保守处理。SDK 若在中间包一层自己的异常类型，
    此处认不出 → 落到保守分支，失效方向同样是安全侧。
    """
    return bool(_CONNECT_PHASE_ERRORS) and isinstance(e, _CONNECT_PHASE_ERRORS)
```

**边界说明（实施时实测修正）**：v1.0 曾写"`ConnectTimeout` 是 `ConnectError` 的子类（httpx 文档保证）"——**本机实测不成立**（MRO：`ConnectTimeout → TimeoutException → TransportError`，与 `ConnectError → TransportError` 是两支），必须显式并列；test_02 用例在实施时抓出了这个错误。`ReadTimeout` 不在名单——读超时说明请求已发出且服务端可能已受理。

### Fix 1b：pre-check 拆标签（agent_client.py:998-1001）

```python
# 原：
if not self._stream_alive:
    return {"error": "stream_lost", "accepted": False, ...}

# 改为：
if not self._stream_alive:
    # pre-check 命中 = POST 从未发出，与"在途请求被断流唤醒"(stream_lost)
    # 严格区分：本标签可安全降级，后者不可。
    return {"error": "stream_down", "accepted": False,
            "text": None, "deltas": []}
```

同步修改 `FallbackAgent._retry_on_fallback`（:1308-1312）：

```python
# 原：
if res.error in ("queue_timeout", "session_busy", "agent_not_ready"):
    return res          # 尚未执行，不是后端故障
if res.error in ("stream_lost", "closed"):
    # 事件流断了：请求可能已经在服务端跑起来了，此时重发同样危险。
    return res

# 改为：
if res.error in ("queue_timeout", "session_busy", "agent_not_ready"):
    return res          # 尚未执行，不是后端故障
if res.error in ("stream_lost", "closed"):
    # 在途请求被断流唤醒：可能已在服务端执行，重发危险，不降级。
    return res
if res.error in ("stream_down", "connect_failed"):
    # 请求从未发出（pre-check 命中 / TCP 连接失败），降级安全。
    return fallback_call() 的既有降级路径（走 :1314-1320 通用逻辑）
```

> 实现时直接把 `("stream_down", "connect_failed")` 并入 ：1314 之后的通用降级分支（即不在 ：1308/:1310 的排除名单里即可），无需单独 if——文档展开是为评审清晰。

### Fix 2：serve 死亡时缩短浪费（agent_client.py:627）

```python
# 原：
self._client.get_httpx_client().timeout = httpx.Timeout(
    30.0, connect=5.0, read=60.0)
# 改为（connect 5s → 2s）：
self._client.get_httpx_client().timeout = httpx.Timeout(
    30.0, connect=2.0, read=60.0)
```

**依据**：serve 是本机 `127.0.0.1` 回环连接，健康时握手 <10ms；2s 已是 200 倍裕量。连接失败路径每跳节省 3s（事故中每条提问 3 跳 ≈ 省 9s）。读超时 60s 不动（正常受理后事件等待不依赖此值，`:1044` 用独立 `ev.wait(timeout)`）。

### Fix 4：`_safe_handle` 打印 traceback（earobot.py:3018-3032）

```python
# 原（:3022-3023）：
except Exception as e:
    print(f"[{now()}] [消息处理异常] {type(e).__name__}: {e}")

# 改为：
except Exception as e:
    import traceback
    print(f"[{now()}] [消息处理异常] {type(e).__name__}: {e}\n"
          f"{traceback.format_exc()}")
```

**依据**：安全规范 12.2 要求日志含"对该事件的详细描述"；本次事故 stdout 丢失后无 traceback 可查，定位只能靠 SDK debug 文件反推。traceback 输出到 stdout（即 `logs/bot-stdout.log`），仅本机文件、不外发（12.3 访问限制满足）。

### Fix 5：失败日志补打 detail（earobot.py:1226-1227）

```python
# 原：
if not res.ok and res.error:
    print(f"[{now()}] [agent] 失败({res.error}): chat={chat_key}")

# 改为：
if not res.ok and res.error:
    detail = res.meta.get("detail") or res.meta.get("error_detail") or ""
    print(f"[{now()}] [agent] 失败({res.error}"
          f"{'|' + detail if detail else ''}): chat={chat_key}")
```

> 安全（建议 12.3 / 12.4 防日志注入与敏感信息）：detail 截断 300 字符（Fix 1 已截）；detail 来自 SDK 异常文案，不含凭据（凭据仅在 `_start` 的环境变量与 serve 进程内，不在异常文案路径上）。群内回复文案不变——用户仍只见兜底话术，不暴露内部错误细节。

---

## 类设计（修改点总表）

| 类/函数 | 文件:行 | 修改 | 性质 |
|---|---|---|---|
| `_is_connect_phase_error`（新增） | agent_client.py 错误分类区 | 新增 ~12 行模块级函数 | Fix 1 |
| `SdkAgent._prompt` | agent_client.py:998-1026 | pre-check 标签拆分 + 异常分级 | Fix 1/1b |
| `SdkAgent._start` | agent_client.py:627 | connect 5.0→2.0 | Fix 2 |
| `FallbackAgent._retry_on_fallback` | agent_client.py:1285-1320 | 白名单：stream_down/connect_failed 可降级 | Fix 1 |
| `ask_agent_result` | earobot.py:1226-1227 | 失败日志补 detail | Fix 5 |
| `_safe_handle` | earobot.py:3022-3023 | traceback | Fix 4 |

**不改动**（有意保留，防误伤）：
- `session_create_failed` / `http_404` 的既有降级路径（已正确，本次事故中路由靠它存活）；
- `_retry_on_fallback` 的 `transport_uncertain`/`stream_lost` 保守分支（防重复副作用的核心防线）；
- `stream_lost` 在 `_fail_all_waiters`（:688）中的语义不变——它只命中**在途**请求（`_results` 中有 slot 的），与 pre-check 天然互斥；
- `agent_fallback_to_print` 配置语义不变（新增标签默认受它管辖，无需新配置）。

---

## 异常场景设计

| 异常类别 | 场景 | 修复后行为 | 依据 |
|---|---|---|---|
| 系统错误 | serve 死亡 + SSE 已断 | 路由与答疑**都**降级 `-p`（同会话续跑），约 +5~8s 延迟但不再整批失败 | 级别 A 可证明未受理 |
| 系统错误 | serve 存活但 POST 读超时 | `transport_uncertain` 不降级（维持现状），本轮失败下轮恢复 | 已发出、结果未知 |
| 系统错误 | 在途请求遇 SSE 断流 | `stream_lost` 唤醒，不降级（维持现状） | `_fail_all_waiters` 只命中在途 slot |
| 系统错误 | serve 202 但容量拒绝 | `session_busy`（维持现状，不降级） | 服务端明确拒绝 |
| 用户输入错误 | 不涉及（本修复不改变输入处理） | — | — |
| 业务逻辑错误 | 404 会话不存在 | 既有重建重试路径不变（:1103-1107） | 维持现状 |

**事故场景走查（修复后重放 11-12 18:30 事件）**：
1. 提问到达 → 路由 `ask_once`：SDK 建会话失败（connect 2s）→ 降级 `-p` → 路由成功（~4s，与现状同）；
2. 答疑 `ask`：缓存 sid 命中 → `_prompt` pre-check 发现流已断 → `stream_down` → **降级 `-p`，复用同一 session id 续跑** → 正常生成回答（延迟 = 正常回答时间 + 2s 探测）；
3. 群里收到真实回答，而非兜底文案。

---

## 性能设计

| 场景 | 现状 | 修复后 |
|---|---|---|
| serve 健康（>99% 时间） | 零变化（pre-check 通过、POST 正常，不触发任何新逻辑） | 同左，**零回归面** |
| serve 死亡 | 每跳烧 5s connect × 3 跳 ≈ 15s 纯浪费，且答疑永不降级 | 每跳 2s × 3 ≈ 6s，且答疑降级后正常出答案 |
| `-p` 降级频次 | 仅 `session_create_failed`/404 触发 | 新增两个标签触发；正常路径不触发，量级不升 |

无新增数据库/网络调用；`_is_connect_phase_error` 为纯内存类型名判断（纳秒级）。

## 过载控制设计

不涉及。本修复不改变并发模型（`ConcurrencyGate` 每键串行 + 全局 slot 不动）；降级到 `-p` 仍受 print gate 约束，无放大风险（每次提问最多 1 次降级，不会级联重试——`_retry_on_fallback` 只降级一层）。

## 监控&告警设计

单机 Python 常驻脚本，无监控平台接入（与现状一致）。可观测性提升：
- 降级发生时 stdout 出现 `[agent] 本次降级到 -p: ...` + 失败原因 detail（Fix 5），运维按行 grep `logs/bot-stdout.log` 即可发现 serve 死亡；
- `_safe_handle` traceback（Fix 4）使任何消息处理异常可在日志直接定位，不再需要 SDK debug 文件反推。

## 日志设计

| 时间点 | 级别 | 字段 | 方式 |
|---|---|---|---|
| `_prompt` 连接阶段失败 | print | `[agent] 建会话异常/失败`（既有）+ 新：失败标签 | stdout（`logs/bot-stdout.log`） |
| 降级发生 | print | `本次降级到 -p` + `失败(error|detail)`（Fix 5） | 同上 |
| `_stream_events` 重连 | print | `SSE 订阅断开(...)，Ns 后重连`（既有，退避 1→30s） | 同上 |
| 消息处理异常 | print | 异常类型+消息+**完整 traceback**（Fix 4） | 同上 |

遵循安全规范：日志含时间戳（`now()`）、进程上下文（chat_key）、成败标识（ok/failed）、详细描述（detail 截断 300 字）；不记录凭据；文件型日志仅运行账号可读写（12.2/12.3）。

---

## 测试方案（新增 `tests/test_agent_fallback.py`，预计 10 用例）

| # | 用例 | 断言 |
|---|---|---|
| 1 | `session_prompt_async.sync_detailed` 抛 `httpx.ConnectError` | slot.accepted=False, error=connect_failed |
| 2 | 同上抛 `httpx.ConnectTimeout` | 同上 |
| 3 | 抛 `httpx.ReadTimeout` | slot.accepted=True, error=transport_uncertain |
| 4 | 抛普通 `Exception` | 同上（保守默认） |
| 5 | `_stream_alive=False` pre-check | error=stream_down, accepted=False |
| 6 | FallbackAgent.ask：mock SDK 返回 stream_down → **PrintAgent.ask 被调用**（降级） | fallback 结果返回 |
| 7 | FallbackAgent.ask：mock SDK 返回 connect_failed → 同上 | 同上 |
| 8 | FallbackAgent.ask：mock SDK 返回 transport_uncertain（accepted=True）→ **PrintAgent.ask 不被调用** | 返回原失败结果 |
| 9 | FallbackAgent.ask：mock SDK 返回 stream_lost（在途唤醒）→ 不降级 | 同上 |
| 10 | 回归：`session_create_failed` → 降级（既有行为不回归） | 同上 |

Mock 策略：monkeypatch `SdkAgent._stream_alive` / `_prompt` 内 SDK 调用点；`FallbackAgent` 用真实例 + stub primary/fallback（复用 `tests/test_stage_b_wiring.py` 的 patch 模式）。另跑全量 215 单测确认零回归。

**真实验证**（实施后）：杀掉 serve 子进程模拟事故 → 发测试提问 → 预期 ~10s 后收到真实回答（降级 -p）且 stdout 出现降级日志；重启 serve 后恢复 SDK 快路径。

## 实施步骤与工作量

| 步骤 | 内容 | 估时 |
|---|---|---|
| 1 | agent_client.py 四处修改（Fix 1/1b/2）+ earobot.py 两处（Fix 4/5） | 0.5h |
| 2 | 新增 10 单测 + 全量回归 | 1h |
| 3 | 真实故障演练（杀 serve 重放）+ `logs/` 日志核对 | 0.5h |
| 4 | 文档：configuration.md 补"serve 死亡自愈"说明 + 本设计文档状态更新 | 0.5h |

合计 ~2.5h（半天）。风险低：全部改动集中在失败路径，正常路径零触碰；回滚 = revert 单个 commit + 重启 bot。

## 评审要点（请拍板）

1. **级别 A 边界**：`ConnectError/ConnectTimeout` 按类型名匹配（而非 isinstance）——SDK 未声明 httpx 依赖也能判，且未来换传输层时失效方向是保守。接受这个取舍吗？
2. **connect 5s→2s**：本机回环 2s 裕量足够；若你担心极端负载下的本机抖动，可维持 5s（只影响死亡场景每跳多等 3s）。推荐 2s。
3. **`stream_down` 与 `stream_lost` 双标签**：是否接受为可读性引入两个标签？（也可只改 `_retry_on_fallback` 判定 `accepted=False` 一刀切，但那会把"在途被唤醒"也误降级——在途 slot 的 accepted 可能已被置 True，实际上 pre-check 的 slot 从未 POST，二者 accepted 语义不同，双标签更精确。推荐保留双标签。）
4. **Fix 4/5（traceback + detail 日志）**：纯日志增强，无行为变化。默认一起实施。

## 评审记录（2026-11-13，全部定案）

| # | 议题 | 结论 |
|---|---|---|
| 1 | ConnectError 识别机制 | **方式 C·守卫式 isinstance**（经评审升级：原类型名匹配有撞名误判风险，isinstance 语义精确；`httpx` 不可用时守卫退化为空元组→永不匹配→保守，两种失效方向都安全）。实施时 test_02 抓出 v1.0 的错误注释（"ConnectTimeout 是 ConnectError 子类"实测不成立），已修正为显式并列 |
| 2 | connect 5s→2s | ✅ 通过 |
| 3 | stream_down/stream_lost 双标签 | ✅ 接受（pre-check 与在途唤醒语义必须区分，一刀切会把 HTTP 4xx/5xx 等其他 accepted=False 生产者也放行） |
| 4 | Fix 4/5 日志增强 | ✅ 随本次一起实施 |

**分支决策**：修复继续提交在 `feature/intent-routing-configuration-driven`（本线工作分支），随既有 MR 批次合入 `feature/intent-routing`。

## 实施结果（2026-11-13）

| 项 | 结果 |
|---|---|
| 代码 | agent_client.py 5 处（`_CONNECT_PHASE_ERRORS`/`_is_connect_phase_error` 新增、`_prompt` 分级、pre-check 标签、`_retry_on_fallback` 白名单、connect 2s）+ earobot.py 2 处（traceback、detail 日志） |
| 测试 | **226 全绿**（215 存量 + 新增 `tests/test_agent_fallback.py` 11 用例）；`test_stage_b_wiring` 的"agent_client 零改动"守卫（前提已被本次经评审修改取代）替换为**降级白名单不变量测试**（拒绝名单必须含 stream_lost/closed 等、必须不含 stream_down/connect_failed） |
| 故障演练 | `tests/_drill_fallback.py`（跑完即删）完整重放 11-12 事故：预热建会话缓存 → 杀演练自己的 serve（父 PID 过滤，线上 bot 22784/serve 6652 未受影响）→ **PHASE3 ok=True degraded=True，13.2s 出真答案**（事故时 17s 兜底文案）；日志佐证 `SDK 未受理即失败(stream_down)，降级 -p` + `续用已有会话: sdk:drill:g:0 → print:drill:g:0 (41de48c9)`（上下文不丢）；PHASE4 ask_once 对称路径通过 |
| 回归面 | 正常路径零触碰（健康 serve 下不触发任何新逻辑）；回滚 = revert 单 commit + 重启 bot |
