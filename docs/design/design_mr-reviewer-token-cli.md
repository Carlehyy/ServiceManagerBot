# 三十六章：mr-reviewer token 统一解析（codehub-cli 优先，localize 第 17 项）

> v1.0 已实施 · 2026-11-23（评审 4 点按推荐全部通过）
> 实施：`scripts/common/token_resolver.py`（CLI 优先 + config 回落 + 60s 缓存）；4 个获取点接入；localize 第 17 项（check/apply/golden/文档 17 项）；check 17/17；helper 实测返回 CLI token
> 背景：2026-11-23 09:08 MR 1400 产出全部 401「认证信息过期」——mr-reviewer 各脚本的 token 只读 `~/.mr-reviewer/config.json`（不读 codehub-cli），CLI 自动刷新后二者脱节，需手动同步。

## 一、现状

| 获取点 | 位置 | 现有逻辑 |
|---|---|---|
| MR 拉取 | `scripts/1-prepare-data/mr_fetcher.py:68 get_token` | `codehub_tokens[domain]` → `codehub_token` |
| manifest 拉取 | `scripts/1-prepare-data/manifest-review/get_mrs_info.py:74-78` | 内联同上 |
| Note 提交 | `scripts/4-submit-review/mr_note_poster.py:101 get_token` | 同上 |
| Discussion 提交 | `scripts/4-submit-review/mr_discussion_poster.py:140 get_token` | 同上 |

`codehub-cli auth token` 已由 服务经理Bot 全链路使用且**自动刷新**（实盘验证 user=p_ServiceManager）。

## 二、方案

### 2.1 新增公共 helper `scripts/common/token_resolver.py`

```python
"""本地适配（第 17 项）：CodeHub token 统一解析。

优先级：codehub-cli auth token（自动刷新）→ config.codehub_tokens[domain] → config.codehub_token。
进程内 60s 缓存，避免单次检视重复起子进程；任何失败静默回落 config。
"""
_CLI_CACHE = {"ts": 0.0, "token": ""}
_CLI_TTL = 60.0

def resolve_codehub_token(config: dict | None, domain: str = "") -> str:
    # 1) CLI（缓存 60s）
    # 2) config.codehub_tokens[domain]
    # 3) config.codehub_token
```

- CLI 调用：`shutil.which("codehub-cli")` + `subprocess.run([exe, "auth", "token"], timeout=10)`，取 stdout.strip()
- 缓存仅存成功值（失败不缓存，下次重试）
- 线程安全：单进程内多线程读写 dict，用简单 time 比较即可（无锁，最坏重复一次 CLI 调用）

### 2.2 四个获取点改为调用 helper

| 文件 | 替换方式 |
|---|---|
| `mr_fetcher.py` | `get_token` 方法体首行插入 `from token_resolver import resolve_codehub_token`（模块顶部）+ `return resolve_codehub_token(self.config, self.domain)` 替换原逻辑 |
| `mr_note_poster.py` | 同上（方法） |
| `mr_discussion_poster.py` | 同上（方法） |
| `get_mrs_info.py` | 内联取值段（74-78 行）替换为 `token = resolve_codehub_token(config, domain)` |

import 路径：这些脚本运行时已把 `scripts/common` 加入 sys.path（现有 `logger_manager`/`generate_report_filename` 同款），`from token_resolver import ...` 即可。

### 2.3 localize 第 17 项

- **check**（`check_adaptations.py`）：
  - `scripts/common/token_resolver.py` 存在且含 `def resolve_codehub_token`
  - 4 个获取点均含 `resolve_codehub_token`
- **apply**（`apply_adaptations.py`）：
  - 写 helper（内容内置在 apply 脚本中，升级后可重复重建）
  - 机械替换 4 处（锚点：`def get_token(self):` 的方法体 / get_mrs_info 的 `token = None` 段）
- **golden**：同步 `scripts/common/token_resolver.py` 与 4 个已改脚本
- **文档**：SKILL.md/README 的「16 项」→「17 项」

## 三、影响分析

| 项 | 影响 |
|---|---|
| 认证行为 | 无变化（仍是 x-auth-token 头），只是 token 来源多了 CLI 优先 |
| 性能 | 每次进程首次 get_token 多一次子进程（~0.3-1s），60s 缓存后为零 |
| 兼容性 | CLI 不存在/失败 → 完全回落现有 config 逻辑（行为等同现状） |
| 多域场景 | CLI 只有单 token（当前仅 codehub-g 一个域）；若未来多域，config.codehub_tokens[domain] 仍可覆盖（CLI 优先仅限默认域——当前实现直接 CLI 优先，多域时需按 domain 判断，暂不引入） |
| 回滚 | 删除 helper + 恢复 4 处原逻辑（localize 可回滚）；或临时删除 codehub-cli 的 PATH（回落 config） |

## 四、评审要点（需拍板）

1. **CLI 优先 + config 回落**是否认可？（推荐是）
2. 缓存 TTL 60s 是否合适？
3. 多域场景当前不做按域区分（CLI 优先全局），接受？（当前只有 codehub-g）
4. localize 第 17 项是否需要同时更新 `check_prerequisites.py` 的 token 检查提示（改为「codehub-cli 或 config」）？（推荐顺带改）

## 五、不做什么

- 不做 token 自动续期（CLI 自己管）
- 不改认证头格式（x-auth-token 已适配）
- 不做多账号/多域 token 路由（超出现状）