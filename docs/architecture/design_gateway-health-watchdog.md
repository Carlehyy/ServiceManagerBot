# 三十五章：重启后补检扫描（窗口内消息 × 四类异常判定）

> v2.0 已实施 · 2026-11-20（评审 5 点全部按推荐拍板）
> v1（网关健康监控）废弃，改为本方案——用户定案：**重启后取时间戳，3 个群往前找 10 分钟消息，检查链接是否已处理，异常则自动补检**。

## 一、需求与判定

**触发**：bot 每次启动（WS 认证成功后延迟执行，不阻塞消息泵）。

**窗口**：启动时间戳往前 10 分钟（`mr_resume_scan_minutes`，默认 10）。

**数据源（双通道）**：
1. **主：本地 `records/chat.jsonl`**——覆盖"已到达但处理中断"的消息（零依赖、可靠）。
2. **可选：网关历史消息** `POST http://127.0.0.1:4084/im_query_history_message`
   （`{group_id, query_count: 50, query_direction: 0}` + `X-Api-Secret`）——覆盖"未到达"的消息（18:05 案例）。
   **实测现状**：接口可调用（code=0），但群/私聊均返回 0 条（WeLink-CLI 侧未就绪）；故设计为**可配置增强**（`mr_resume_scan_history=true`），不可用时静默降级为本地数据源，不报错。

**逐链接判定**（对窗口内 3 个 MR 群中非 bot 发送、含 MR 链接的消息）：

| 检查项 | 判定依据 | 动作 |
|---|---|---|
| ① 未处理 | `state.mr_reviews[repo#id]` **无条目** | 补检（首检；`_start_mr_review` 按 state 自动判首检/复检） |
| ② 处理中断 | `status == "running"`（重启残留） | 走三十四章恢复（stage2 有→续跑产出；无→重排队） |
| ③ 流程没走完 | `status == "done"` 且 `state.mr_output_pending[key].steps` 存在未完成项 | 补检（产出事务幂等，已完成的 Note/Discussion 不重复） |
| ④ 任务失败 | `status == "fail"` | 补检一次（失败回执用户可能未看到） |
| 已处理 | `done` 且产出完整 | 跳过 |

**关于"表情回复"**：网关历史消息响应无表情字段、bot 侧无表情查询 API——**无法检查表情**。以「state 条目 + 产出完整性」作为处理标志（比表情更可靠：表情只证明"收到"，state 证明"处理完"）。

**幂等**：复用 `state.mr_replay.done_msg_ids`（按 msgId，保留 100 条）；已补检过的消息不再重复。

**限流**：单轮最多补检 `mr_resume_scan_max`（默认 3）个，防重启风暴；其余记录日志，下次启动或人工处理。

**补检回执**：引用原消息回复一条（`mr_replay_scan_ack` 模板，二十章已有），说明"检测到未处理的检视请求，已自动补检"。

## 二、实现要点

- 入口：`_on_raw_message` 认证成功分支已有 `mr_replay_on_startup` 开关 → **默认改为开启**（`mr_replay_on_startup=true`），扫描窗口从"30 分钟"改为"10 分钟"（`mr_replay_scan_minutes=10`）。
- 现有 `_replay_scan_on_startup`（二十章）已实现：扫 chat.jsonl → 找含链接+重检意图词且未闭环的消息 → 补检。**本次增强**：
  1. 候选判定从"重检意图词"扩展为「窗口内全部 MR 链接消息」× 四类异常判定（用 state 状态精确判断，不依赖意图词）
  2. 数据源可选叠加网关历史消息
  3. 判定逻辑抽纯函数 `_classify_resume_scan(entry, output_pending, msg_ids_done)` → "skip / first_review / resume / requeue"
- 网关历史消息客户端：`_query_group_history(group_id, count)` → list[dict]；失败返回 []（静默降级）。
- 历史消息解析：`serverSendTime`（epoch ms）落在窗口内 + `content` 提取 MR 链接（复用 `extract_mr_links`）+ `at`/`atAccountList` 判断 @（复检意图词可选）。

## 三、配置（L1 热加载）

| 键 | 默认 | 说明 |
|---|---|---|
| `mr_replay_on_startup` | **`true`**（原 false） | 重启后补检扫描开关 |
| `mr_replay_scan_minutes` | **`10`**（原 30） | 回溯窗口 |
| `mr_replay_max_per_scan` | `3` | 单轮最大补检数 |
| `mr_resume_scan_history` | `false` | 叠加网关历史消息（CLI 就绪后可开） |
| `mr_resume_scan_groups` | `[]`（空=全部 mr_review 群） | 扫描群范围 |

## 四、现场发现（2026-11-20 实测，纳入设计依据）

| 发现 | 影响 |
|---|---|
| 网关存在**两个实例**（PID 8932 残留 + 18016 活跃），均 11/6 启动 | 残留实例可能干扰；启动时应清理非端口 owner 的同名进程（可选加固） |
| 活跃网关 **HTTP API（4084）挂起**（auth_status 超时 60s），WS 正常 | 网关进程级半死；重启后 HTTP 恢复 → 验证了"网关需健康监控"的必要性，但本方案用「历史查询失败即降级」应对 |
| 历史消息接口对群/私聊返回 **0 条**（WeLink-CLI 未就绪） | 历史补拉暂不可用，主数据源必须为本地 chat.jsonl |

## 五、影响分析

- 现有功能无改动（`_replay_scan_on_startup` 增强，默认开启后每次重启多一次扫描，成本可忽略）
- 误补检风险：state 判定精确（done+产出完整必跳过）；补检走正式流程（去重/排队/产出幂等）
- 回滚：`mr_replay_on_startup=false`
- 与三十四章协同：② running 场景直接复用中断恢复逻辑，不重复实现

## 六、评审要点（需拍板）

1. `mr_replay_on_startup` 默认开启是否接受？（原默认关闭）
2. 窗口 10 分钟是否合适？
3. ④ fail 是否补检？（推荐补检一次）
4. 历史消息增强默认关闭（CLI 未就绪），后续确认 CLI 可用再开——接受？
5. 启动时清理残留网关实例（同名非端口 owner 进程）是否做？（推荐做，一次加固）

## 七、不做什么

- 不做表情状态检查（无 API）
- 不做持续健康监控（v1 方案废弃；本方案只在重启时兜底）
- 不做跨重启的长期漏检追溯（只看 10 分钟窗口）

## 八、实施记录

2026-11-20 已按评审推荐全部落地（5 点拍板）：

- **补检扫描**：增强 `_replay_scan_on_startup`——窗口内全部 MR 链接消息按 state 逐条判定（未处理/中断/产出未完成/失败），不再依赖"重检意图词"。
- **判定纯函数**：`_classify_resume_scan(entry, output_pending, msg_ids_done)` → `skip / first_review / resume / requeue`，便于单测与复用。
- **网关历史消息**：`_query_group_history(group_id, count)` 客户端，失败静默降级为本地 `records/chat.jsonl`，不报错、不阻塞消息泵。
- **启动清理**：`_cleanup_stale_gateways` 清理同名非端口 owner 的残留网关实例（现场发现的 PID 8932 双实例问题）。
- **配置**：`mr_replay_on_startup=true`、`mr_replay_scan_minutes=10`、`mr_resume_scan_history=false`（CLI 就绪后再开）；单轮上限 `mr_replay_max_per_scan=3`。
- **行为**：默认窗口 10 分钟；单轮最多补检 3 个；`fail` 补检一次；启动时清理残留网关实例。