# 三十四章：MR 检视中断恢复 + 管理注入入口（队列不丢 + running 不死得无声）

> v1.1 已实施 · 2026-11-20（评审要点 1-6 全部拍板通过）
> 实施：running 落盘（`_run_mr_review` 开跑写 STATE，含 pid）；孤儿清理升级（标记+收集 `_resume_pending`，WS 认证后 `_resume_interrupted` 分流：stage2 有→`_resume_output` 续跑 / 无→`_enqueue_mr` 重排队 / notify_only / 超额 skip；双通道通知 `_notify_resume`）；分流与频控抽纯函数 `_classify_resume_action` / `_review_inject_allow`（单测覆盖）；`POST /review` 注入入口（管理员校验+频控 5/min+合成消息走 `_safe_handle`）；配置三件套 `mr_review_resume_mode/max` + `mr_review_inject_max_per_min`。335 单测绿。
> 背景：2026-11-20 17:13 MR 175 检视请求落进 WS 断连窗口丢失（三十二章已修心跳）；17:20 bot 重启把正在跑的 MR 1400 检视 agent 杀掉，**无恢复、无通知、连 state 痕迹都没有**。
> v1.1 增补：1400 补检时因"bot 无法从外部注入消息"走了手动管线（复用检视代码路径、跳过表情、手工补 AGENT/_mr_queue）——本章新增 §6 管理注入入口，让后台 CodeAgent 会话能用与真实消息**完全一致**的流程触发检视。

## 一、现状核查（已确认事实）

| 机制 | 状态 | 位置 |
|---|---|---|
| 排队队列持久化 | ✅ 已有 | `_mr_queue_save` → `STATE["mr_queue"]`；启动时 2594 行恢复入队 |
| TTL 到期处理 | ✅ 已有（群提示"请重贴链接"，非静默） | `_drain_mr_queue` / `_mr_queue_expire` |
| 队列满拒绝 | ✅ 已有（群提示） | `_enqueue_mr` |
| 产出事务（幂等跳过已完成步骤） | ✅ 已有（二十四章） | `STATE["mr_output_pending"]` |
| 启动孤儿清理（running→interrupted） | ⚠️ **代码存在但从未生效** | 2602-2614 行 |

### 缺口 1：running 状态从不落盘（孤儿清理形同虚设）

`_run_mr_review` 开跑只写**内存** `self._mr_tasks[key] = {"status": "running", ...}`（4823/4840 行）；
`STATE["mr_reviews"][key]` 只在**完成时**写 done/fail（5067-5071 行）。

→ 启动孤儿清理扫 `STATE["mr_reviews"]` 里的 running，**永远扫不到**。
→ 今日 4 次重启（15:01/15:13/15:23/17:20）日志均无"孤儿清理"打印，MR 1400 死后 STATE 里连条目都没有（已实测验证）。

### 缺口 2：中断后无通知、无恢复

即便孤儿清理生效，interrupted 只改字段，触发人无感知，任务不续跑。

## 二、方案

### 1. running 状态落盘（缺口 1 修复）

`_run_mr_review` 开跑时同步写入 STATE：

```python
state = self._mr_state()
state[key] = {**(state.get(key) or {}),
              "status": "running", "started_at": now(),
              "trigger": task.sender, "group_id": task.group_id,
              "msg_id": task.msg_id, "mr_url": task.mr_url,
              "force_recheck": task.force_recheck,
              "depth": task.depth, "is_recheck": task.is_recheck,
              "recheck_seq": task.recheck_seq}
save_state(STATE)
```

完成时已有合并写入（5067-5071）自动覆盖 running → done/fail，无需改动。

### 2. 孤儿清理升级为「中断恢复流程」（缺口 2 修复）

启动时扫描 `STATE["mr_reviews"]` 中 `status=="running"` 的条目（此时必为上次运行的中断残留）：

```
对每条中断任务：
  ① 按 temp 目录进度分流：
     - analysis_stage2.json 存在 → agent 分析已完成
         → 只重跑产出阶段（构造 task → _execute_mr_output，二十四章事务自动幂等跳过已完成步骤）
     - 无 stage2 → agent 未完成分析 → 重新入队（构造队列条目 → _enqueue_mr，占队列位走正常调度）
  ② 恢复上限：单次重启最多恢复 mr_review_resume_max 个（默认 3），超出仅通知
  ③ 无论恢复与否 → 私信触发人：
     "你的 MR 检视因 bot 重启中断（已分析 X%），已自动续跑/已重新排队，完成后将照常回帖"
  ④ STATE 中该条目写入 interrupted_at + resume_action（审计）
```

### 3. 配置（L1 热加载）

| 键 | 默认 | 说明 |
|---|---|---|
| `mr_review_resume_mode` | `auto` | `auto`：按进度自动续跑/重排队；`notify_only`：只私信通知不自动恢复 |
| `mr_review_resume_max` | `3` | 单次重启最大自动恢复数 |

### 4. 关键实现细节

- **去重豁免**：续跑/重排队需绕过 24h 去重窗口与"进行中"检查——恢复路径加 `resume=True` 参数直通 `_start_mr_review`/`_enqueue_mr`（只在启动恢复流程内部使用，外部消息不可达）。
- **已有产出复用**：stage2 已有 → 重跑产出阶段时，二十四章事务的 `steps` 幂等键与 `seq` 需要沿用中断前的值（从 temp 的 coordinator / pending 记录恢复），避免 Note 重复发布（Note 本身有 --noteId 复用兜底，Discussion 有行号级去重兜底，风险可控）。
- **队列恢复顺序**：先恢复 running（产出续跑优先），再排无产出的重新入队，最后才处理 `STATE["mr_queue"]` 里排队中的新任务？——**否**：排队中的任务顺序不变，恢复任务**追加到队尾**，避免重启后恢复风暴挤占正常请求。产出续跑不受队列限制（轻量，只跑脚本）。
- **私聊上下文**：触发人 trigger 是工号（如 z00947573），私信用 `_admin` 通道（send_group_message 私聊形式），工号无效（已离职）时降级为群内 @ 提示。

## 三、影响分析

| 项 | 影响 |
|---|---|
| 性能 | 无（启动时一次扫描；注入入口仅多一个 HTTP 路由） |
| 重复检视风险 | stage2 已有时只跑产出（Note PUT 复用 + Discussion 行号去重兜底）；无产出时全新检视（等价人工重贴） |
| 已合并/关闭 MR 的恢复 | 检视管线对无效 MR 自然失败并回报触发人，不做前置校验（保持简单） |
| 回滚 | 配置 `mr_review_resume_mode=notify_only` 即退化为只通知 |

### v1.1 注入入口影响

| 项 | 影响 |
|---|---|
| 现有功能 | `/send` 回调不受影响（同一 aiohttp app 新增路由）；消息链路零改动（合成消息只是多一种来源） |
| 消息链路 | `_safe_handle` 的异常兜底对注入消息同样生效（处理出错会回执给 sender） |
| 兼容性 | `msgId=inject-*` 不与真实 msgId 冲突；引用回复对合成 msgId 退化为普通消息（既有兜底） |
| 安全 | 仅 127.0.0.1 + 管理员校验 + 频控；不暴露新攻击面 |
| 回滚 | 不注册 `/review` 路由即完全回退（纯增量，无状态残留） |

## 六、管理注入入口（v1.1 增补：HTTP POST /review）

### 6.1 背景与目标

2026-11-20 MR 1400 补检实证：外部（后台 CodeAgent 会话）无法触发 bot 检视，
只能走一次性手动管线（脚本复用 `_run_mr_review`），暴露三个问题：

| 问题 | 手动管线的表现 | 统一入口的效果 |
|---|---|---|
| agent 后端需手工构建 | `AGENT=None` 被跳过（"初始化之前"） | bot 进程内天然就绪 |
| 内存态缺失 | `_mr_queue`/`_mr_running` AttributeError | 同左，天然存在 |
| 表情/引用回复缺失 | 需 bot 进程 WS 连接，只能跳过 | bot 进程内直接可用 |

**目标**：后台 CodeAgent 会话贴 URL 或发「补检/重检 + MR编号」即可触发检视，
流程与外部真实消息**完全一致**（去重 → 补检命令路由/链接提取 → 排队 →
检视管线 → 表情/群回执/私信 → state 落盘），**零逻辑分叉**。

### 6.2 方案：合成消息走既有消息处理链路（方案 A）

现有 aiohttp 回调服务（127.0.0.1:4081，`/send` 同级）新增 `POST /review`：

```
POST /review
{"url": "https://codehub-g.huawei.com/.../merge_requests/1400",
 "mrId": "1400",                    # 可选（与 url 二选一；只传 mrId 时按 state/chat 记录定位）
 "sender": "l30026134",             # 可选，默认管理员 _admin_acct()
 "groupId": "812115498060886761",   # 可选；缺省为私聊形态（groupId="0"）
 "text": "补检 1400"}               # 可选；缺省时按 url/mrId 合成消息文本
```

处理路径（关键：**不新增任何检视逻辑**）：

```
/review 收到请求
  → 校验：sender ∈ 管理员列表（防本机其他进程滥用），非法 → 403
  → 合成 parsed 消息（与 WS 消息解析产物同构）：
      {"groupId": groupId or "0", "sender": sender,
       "senderName": sender, "msgId": f"inject-{ts}",
       "content": text or url 或 "补检 {mrId}"}
  → asyncio.create_task(self._safe_handle(parsed))   ← 真实消息同一条链路
  → 立即返回 {"ok": true, "mode": "queued",
              "note": "已按真实消息流程受理，结果见群/私信回执"}
```

`_safe_handle → handle_message` 链路里**已具备**的能力（注入后全部生效）：
- URL 提取 → 首检/重检自动判定（`is_recheck` 按 state）
- `MR_NUM_CMD_RE` 补检/重检命令路由（ch29，私聊形态已支持）
- 进行中/24h 去重窗口检查
- 检视排队（同 repo 互斥、并发上限、群轮询）
- 表情回执 / 引用回复（msgId 为合成值 → 引用退化为普通消息，5057 行已有兜底）
- state 落盘 / 产出事务 / 私信作者

**为什么不用方案 B（`/review` 直调 `_start_mr_review`）**：需要复制命令解析、
去重、排队三段逻辑，形成第二入口——任何后续对消息链路的改动都要同步两处，
1400 手动管线的教训正是"复用但不等价"。

### 6.3 使用方式（后台 CodeAgent 会话）

```
curl -X POST http://127.0.0.1:4081/review \
  -H "Content-Type: application/json" \
  -d '{"url": "https://codehub-g.huawei.com/IT_Environment_Control/.../merge_requests/1400"}'
```

返回受理确认（不等待检视完成，结果走群/私信回执——与真实消息一致）。
后台会话可轮询 `GET /review/status`（可选，返回 `_mr_queue_status_text()` 同款清单）。

### 6.4 安全与过载

| 项 | 设计 |
|---|---|
| 监听地址 | 127.0.0.1（与 /send 一致，不暴露外网） |
| 权限 | sender 必须在管理员列表（复用进度查询的 admin 校验），否则 403 |
| 频控 | 合成消息走真实去重（进行中/窗口内直接拒绝并回执"已在流程中"），无需独立限流 |
| 注入频率 | 上限：每分钟 ≤5 次（防脚本死循环打爆队列），超出 429 |

### 6.5 日志与审计

- `[注入] sender=... text=... msgId=inject-...`（受理）
- 合成消息进入 `_safe_handle` 后的日志与真实消息完全同构（可观测、可对照）
- state 无新字段（复用 `mr_reviews` 既有结构；`msg_id=inject-*` 前缀即审计标识）

## 四、评审要点（需拍板）

1. **默认恢复模式**：推荐 `auto`（自动续跑/重排队 + 私信告知）；是否接受全自动？
2. **通知渠道**：推荐"私信触发人 + 群内引用回复一条简要说明"双通道；还是只私信？
3. **恢复上限 3** 是否合适？（一般重启时 running ≤ 并发上限 5）
4. 产出续跑是否需要走队列？（推荐不走——纯脚本执行，轻量）
5. **注入入口方案 A**（合成消息走 `_safe_handle`，零逻辑分叉）是否认可？回执形态默认私聊（groupId 缺省"0"），需要群回执时显式传 groupId——是否接受？
6. **注入频控 5 次/分钟**是否合适？

## 五、不做什么

- 不做 WeLink 历史消息补拉（断连丢消息已由三十二章心跳修复收敛）
- 不改检视管线本身（三十一章知识库、Note/Discussion 提交逻辑不动）
- 不做「重启前优雅停机」（Windows 服务化是另一个课题）
- 注入入口不做独立检视逻辑（方案 B 已否决——第二入口必然与消息链路漂移）
