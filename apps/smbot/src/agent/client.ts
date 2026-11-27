/** Agent 会话接口。开发期默认不连真实模型；由调用方注入实现。 */

export interface AgentClient {
  dropSession(convKey: string): void
  ask(prompt: string, opts: { convKey: string; timeoutSec?: number; kind?: string; runId?: string }): Promise<string>
}

export class MemoryAgentClient implements AgentClient {
  readonly sessions = new Set<string>()
  dropSession(convKey: string): void {
    this.sessions.delete(convKey)
  }
  async ask(prompt: string, opts: { convKey: string }): Promise<string> {
    this.sessions.add(opts.convKey)
    return `（Agent 未配置，已记录会话 ${opts.convKey}，提示长度 ${prompt.length}）`
  }
}
