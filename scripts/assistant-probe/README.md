# 个人助手离线验收包 0.1.0

只在非生产测试机运行。解压到本地可写、可执行的短路径。无需平台账号、API 密钥、远程模型、虚拟机、npm 安装或管理员权限。没有后台服务需要启动或保留。包自带 Node 24.24.0、Pi 1.11.0、MXC 1.2.0 和对应架构依赖。运行时使用合成数据、临时目录和一个随机的本地回环端口。

## 运行

- **Windows 11 x64** 双击 `run.cmd`。命令行可用 `run.cmd --no-pause`。需要系统具备原生 ProcessContainer，具体门槛见 [微软版本表](https://github.com/microsoft/mxc/blob/main/docs/backends/process-container/os-version-support.md)。Windows 10 或缺失相关更新时预期会被拦截。MXC 在部分 Windows 版本会收集[必要诊断事件](https://github.com/microsoft/mxc/blob/main/docs/telemetry.md)。验证不需要联网，可在断网环境运行。
- **Linux x86-64** 用普通用户在解压目录运行 `./run.sh`。建议 Debian 12 或等效环境。需要 glibc 2.34 及以上、libcap2、libselinux、非特权用户命名空间、systemd 用户会话和已委派的 cgroup v2 CPU、内存及 pids 控制器。包内含 Debian 的 Bubblewrap 0.12.0，仅从本目录调用。普通 Docker 容器可能缺少所需能力，不需要改动现有平台容器或关闭系统安全策略。
- 完成后查看包根目录的 `report-<时间戳>.json`，每次生成新文件。没有报告时检查架构、写入权限与可执行权限。若两端都运行，请分别保留两份报告。报告只含版本、测试阶段、检查项、数值和固定错误类别，不包含账号、目录、脚本输出或密钥。

## 如何判读

| 结果 | 含义 |
| --- | --- |
| `PROBE_PASSED` | 当前主机通过下列有限检查，仍有 `pending` 项。不能据此判定整个产品通过验收 |
| `BLOCKED` 或非零退出 | 环境不支持、运行异常或断言失败，不能放行。不会切换到普通 Shell |
| `MAC_DIAGNOSTIC_ONLY` | 仅开发机诊断，不能替代任一目标系统 |

`preflight` 检查启动环境，`native-backend` 检查原生沙箱。进入 `concurrent-workspaces` 后，两个 Pi 实例在独立限制组内处理同名 CSV，预期和为 3 和 17。各自尝试读取另一份合成输入、在另一目录写入测试文件、读取父进程测试变量、连接已由宿主验证可达的回环监听。任一成功均会阻断。两端都运行后才放行计算，随后进入 `timeout-with-peer`。甲的子进程已启动时，乙必须在甲超时返回前完成另一轮处理。甲应超时退出且无迟到写入。每次执行后检查进程组只剩验证进程。

每组试验上限为约半核、512 MiB、64 个任务。Linux 的任务数含线程，Windows 按进程计。读取系统生效的限制并核对工作负载归属。连续计算 1.5 秒，以 CPU 时间除以墙钟时间，短窗口容许波动至 0.68 核。Linux 还要求限流计数增加。Windows CPU 硬上限基于整机逻辑处理器数换算。这些是验收参数，不代表生产容量。

`workers` 中的 `user-manager` 表示 systemd 会话或临时单元失败，`limits` 表示资源控制设置或回读失败，`cpu` 表示限流证据不符合预期，`membership-or-execution` 表示执行失败或无法确认组内进程，`cleanup` 表示回收异常。其余失败按 `worker-failed` 处理。单个任务失败时另一方可能因未到达同步点一起失败。

## 覆盖边界

- 只读回内存和任务数硬上限，不主动耗尽内存、创建大量进程或写满磁盘。磁盘硬配额、内存及进程达到上限后的行为尚需专项验证。
- 仅检查隔离工作目录和回环访问，不证明所有网络、链接、特殊文件与撤权路径都安全。没有接入真实登录和平台调度，双任务并发不代表主站负载测试。
- Windows 使用 MXC ProcessContainer 加 Job Objects。Linux 使用 MXC Bubblewrap 加 systemd 用户单元。不覆盖 Windows 10 AppContainer 或 nsjail。
- 运行后可移除解压目录。包内的 `SHA256SUMS` 可用于核查解压文件，运行生成的报告不在清单内。Linux 目录中的 `tools` 含 Bubblewrap 许可和对应源码，Node 许可见 `runtime/LICENSE`，其他依赖许可在各自包内。
