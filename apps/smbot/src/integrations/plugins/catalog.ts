import { createHash } from "node:crypto"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { z } from "zod"
import { mcpProvider, type Scope } from "../../personal-assistant/registry.js"
import { PluginError } from "./archive.js"

export type ToolRule = {
  description: string
  effect: "read" | "write"
  schema: z.ZodObject<Record<string, z.ZodString>>
  preview?: (args: Record<string, unknown>) => string
  target?: (args: Record<string, unknown>) => string
}
export type Service = {
  name: string
  target?: string
  credentialLabel: string
  tools: Record<string, ToolRule>
  connect: (scope: Scope, secret: string) => Promise<Client>
}
export type Catalog = Map<string, Service>

export function notesCatalog(address?: string, previewFetch?: (memberId: number) => typeof fetch): Catalog {
  let url: URL | undefined
  if (address) {
    try {
      const parsed = new URL(address)
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.search && !parsed.hash)
        url = parsed
    } catch {
      /* invalid deployment settings disable this integration only */
    }
  }
  const title = z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
  return new Map([
    [
      "notes",
      {
        name: "个人笔记",
        target:
          url &&
          createHash("sha256")
            .update("notes:v1:" + url.href)
            .digest("hex"),
        credentialLabel: "笔记服务访问令牌",
        tools: {
          read: { description: "按标题查询我的笔记", effect: "read", schema: z.strictObject({ title }) },
          save: {
            description: "保存笔记的标题和正文",
            effect: "write",
            target: (args) => String(args.title),
            preview: (args) => "保存笔记「" + args.title + "」\n" + args.text,
            schema: z.strictObject({ title, text: z.string().max(4000).regex(/\S/u) }),
          },
        },
        async connect(scope, secret) {
          const endpoint = url
          if (!endpoint) throw new PluginError("笔记服务尚未配置")
          const client = new Client({ name: "personal-plugins", version: "1" })
          const transport = new StreamableHTTPClientTransport(endpoint, {
            fetch: async (input, init) => {
              scope.check()
              if (String(input) !== endpoint.href) throw Error("unexpected_endpoint")
              const headers = new Headers(init?.headers)
              headers.set("authorization", "Bearer " + secret)
              const subs = init?.signal ? [scope.signal, init.signal] : [scope.signal]
              return (previewFetch?.(scope.memberId) ?? fetch)(input, {
                ...init,
                headers,
                redirect: "error",
                signal: AbortSignal.any(subs),
              })
            },
          })
          try {
            await client.connect(transport, { signal: scope.signal, timeout: 8000 })
            scope.check()
            return client
          } catch (error) {
            await client.close().catch(() => {})
            throw error
          }
        },
      },
    ],
  ])
}

export async function openMcp(
  service: Service,
  scope: Scope,
  secret: string,
  id: string,
  version: string,
  selected: string[],
  granted: () => boolean,
) {
  const client = await service.connect(scope, secret)
  const provider = await mcpProvider(scope, client, {
    id,
    version,
    tools: service.tools,
    allowed: (key) => selected.includes(key) && granted(),
    filterText: (text) => text.replaceAll(secret, "[已隐藏]"),
    validate(key, input) {
      const expected = Object.keys(service.tools[key]!.schema.shape).sort()
      const fields = z.record(z.string(), z.object({ type: z.literal("string") })).parse(input.properties)
      if (
        JSON.stringify(Object.keys(fields).sort()) !== JSON.stringify(expected) ||
        JSON.stringify(z.array(z.string()).parse(input.required).sort()) !== JSON.stringify(expected)
      )
        throw new PluginError("远端工具参数不匹配，请核对服务版本")
    },
  })
  if (provider.tools.length !== selected.length) {
    await provider.close?.()
    throw new PluginError("远端未提供全部所选工具，请调整选择")
  }
  return provider
}
