import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { z } from "zod"
import { notesCatalog } from "../../src/integrations/plugins/catalog.js"

// Stateless HTTP transport over an in-memory fetch. No external network or shared data.
export function previewNotes() {
  const notes = new Map<string, Map<string, string>>()
  const calls: string[] = []
  const handle =
    (memberId: number): typeof fetch =>
    async (url, init) => {
      const request = new Request(url, init)
      if (request.method === "GET") return new Response(null, { status: 405 })
      const authorization = request.headers.get("authorization")
      if (!authorization?.startsWith("Bearer ") || authorization.endsWith(" invalid"))
        return new Response(null, { status: 401 })
      const owner = memberId + ":" + authorization
      const data = notes.get(owner) ?? new Map<string, string>()
      notes.set(owner, data)
      const server = new McpServer({ name: "preview-notes", version: "1" })
      server.registerTool("read", { inputSchema: { title: z.string() } }, async ({ title }) => {
        calls.push("read")
        return { content: [{ type: "text", text: data.get(title) ?? "没有找到该笔记" }] }
      })
      server.registerTool("save", { inputSchema: { title: z.string(), text: z.string() } }, async ({ title, text }) => {
        calls.push("save")
        data.set(title, text)
        return { content: [{ type: "text", text: "已保存" }] }
      })
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      await server.connect(transport)
      try {
        return await transport.handleRequest(request)
      } finally {
        await server.close()
      }
    }
  return { handle, calls, catalog: notesCatalog("https://notes.invalid/mcp", handle) }
}
