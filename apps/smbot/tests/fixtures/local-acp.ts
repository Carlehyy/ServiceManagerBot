/**
 * 测试专用的本机子进程传输：与改造前的 stdio 启动行为一致（shell:false、固定 args/cwd、原样 env、stdio 全管道）。
 * 生产代码没有任何入口能在服务本机启动进程；只有测试夹具用它跑假 ACP agent。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { AcpConnection, type AcpSessionOptions, type AcpTransport, type AcpTransportFactory, type AcpTransportSink } from "../../src/agent/acp/stdio.js"

export interface LocalAcpOptions extends AcpSessionOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
}

class LocalProcessTransport implements AcpTransport {
  private stderr = 0

  constructor(private readonly child: ChildProcess) {}

  get stderrBytes(): number { return this.stderr }

  /** 只累计字节数：stderr 内容一律不保留（与生产传输同一口径）。 */
  countStderr(bytes: number): void { this.stderr += bytes }

  write(data: string): boolean {
    const stdin = this.child.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false
    try {
      stdin.write(data)
      return true
    } catch {
      return false
    }
  }

  endInput(): void {
    const stdin = this.child.stdin
    if (stdin && !stdin.destroyed && !stdin.writableEnded) stdin.end()
  }

  terminate(): void {
    this.child.kill("SIGTERM")
  }

  kill(): void {
    this.child.kill("SIGKILL")
  }
}

export function localTransportFactory(options: LocalAcpOptions): AcpTransportFactory {
  return (sink: AcpTransportSink) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    })
    const transport = new LocalProcessTransport(child)
    child.stdin?.on("error", () => sink.writeFailed())
    child.stdout?.on("data", (chunk: Buffer) => sink.data(chunk.toString("utf8")))
    child.stdout?.on("end", () => sink.end())
    child.stdout?.on("error", () => sink.end())
    child.stderr?.on("data", (chunk: Buffer) => transport.countStderr(chunk.length))
    child.on("spawn", () => {
      /* 已启动 */
    })
    child.on("error", () => sink.spawnFailed())
    child.on("exit", (code, signal) => sink.exit(code, signal))
    return transport
  }
}

/** 与改造前 `new AcpConnection({ command, args, cwd, env, sessionCwd, model })` 等价的测试连接。 */
export class LocalAcpConnection extends AcpConnection {
  constructor(options: LocalAcpOptions) {
    super(localTransportFactory(options), options)
  }
}
