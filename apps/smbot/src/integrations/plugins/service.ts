import { knownRelease, marketId, releases, type MarketManifest } from "./octop.js"
import { compareVersions, PluginMarketStore, snapshot, type Snapshot } from "./market.js"
import { customPackage, octopPackage, unavailable } from "./download.js"
import { CallJournal } from "./calls.js"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { AuthService } from "../../admin/auth.js"
import { AccountStorage } from "../../config/account-storage.js"
import type { XiaolubanService } from "../service.js"
import { builtin, inspectArchive, manifest, PluginError, type Manifest } from "./archive.js"
import { openMcp, type Catalog } from "./catalog.js"

import { HttpTargets, hash } from "./http-targets.js"
import { UpstreamError } from "./github.js"
import { executeHttp } from "./http-client.js"
import { safeKey, value, valuesFor } from "./http-contract.js"
const installation = z.strictObject({
  id: z.uuid(),
  source: z.enum(["market", "personal"]).optional(),
  history: z.array(snapshot).optional(),
  archive: snapshot.shape.archive,
  manifest: z.union([manifest, z.literal("xiaoluban"), marketId]),
  instructions: z.string().min(1).max(4096).optional(),
  selected: z.array(z.string()).max(16),
  values: z.record(safeKey, value).optional(),
  secrets: z.record(z.string(), z.string().min(1).max(4096)).optional(),
  policy: z.string().optional(),
  digest: z.string().length(64).optional(),
  configVersion: z.uuid().optional(),
  secret: z.string().min(1).max(4096).optional(),
  endpoint: z.string().optional(),
  verified: z.enum(["ok", "failed"]).optional(),
  disabled: z.boolean().optional(),
  grant: z.strictObject({ version: z.uuid(), credentials: z.number(), generation: z.string() }).optional(),
})
const document = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  owner: z.string(),
  revision: z.int().nonnegative(),
  items: z.array(installation).max(32),
})
type Doc = z.infer<typeof document>
export type Installation = z.infer<typeof installation>
export type Identity = NonNullable<ReturnType<AuthService["pluginIdentity"]>>
const legacyConfig = z.strictObject({
  selected: z.array(z.string()).min(1).max(16),
  credential: z.union([
    z.literal("keep"),
    z.literal("clear"),
    z.strictObject({ replace: z.string().regex(/^[!-~]{1,4096}$/) }),
  ]),
})
const httpConfig = z.strictObject({
  selected: legacyConfig.shape.selected,
  values: z.record(safeKey, value),
  credentials: z.record(
    z.string(),
    z.union([
      z.strictObject({ op: z.literal("keep") }),
      z.strictObject({ op: z.literal("clear") }),
      z.strictObject({ op: z.literal("replace"), value: z.string().regex(/^[!-~]{1,4096}$/) }),
    ]),
  ),
  targetVersion: z.string().optional(),
})
export const configSchema = z.union([legacyConfig, httpConfig])
const changed = () => new PluginError("插件或账号已更新，请刷新后重试", 409)
export function details(item: Installation) {
  if (item.manifest === "xiaoluban") return builtin
  if (typeof item.manifest === "string") return releases.find((r) => r.manifest.id === item.manifest)!.manifest
  return item.manifest
}
export function instance(doc: Doc, id: string) {
  const item = doc.items.find((i) => i.id === id)
  if (!item) throw new PluginError("未找到插件", 404)
  return item
}

export class Plugins {
  readonly market: PluginMarketStore
  readonly calls: CallJournal
  private readonly store: AccountStorage
  private readonly active = new Map<number, Map<AbortController, Set<string>>>()
  constructor(
    directory: string,
    private auth: Pick<AuthService, "pluginIdentity">,
    readonly xiao: XiaolubanService,
    readonly catalog: Catalog,
    readonly targets = new HttpTargets(),
    readonly visible = { debug: true, history: true, cards: true },
  ) {
    this.market = new PluginMarketStore(directory)
    this.calls = new CallJournal(directory)
    this.store = new AccountStorage(directory, "personal-plugins")
  }
  member(id: number) {
    const member = this.auth.pluginIdentity(id)
    if (!member) throw new PluginError("请使用普通成员账号登录", 403)
    return member
  }
  read(member: Identity): Doc {
    const data = this.store.read(member.id)
    if (data === undefined) return { version: 1, owner: member.owner, revision: 0, items: [] }
    const parsed = document.parse(data)
    if (parsed.owner !== member.owner) throw changed()
    return parsed
  }
  watch(id: number, items: Pick<Installation, "id">[]): { signal: AbortSignal; close: () => void } {
    const controller = new AbortController()
    const active = this.active.get(id) ?? new Map<AbortController, Set<string>>()
    active.set(controller, new Set(items.map((item) => item.id)))
    this.active.set(id, active)
    return {
      signal: controller.signal,
      close: () => {
        controller.abort()
        active.delete(controller)
        if (!active.size) this.active.delete(id)
      },
    }
  }
  private save(member: Identity, doc: Doc, revoked?: string) {
    const live = this.member(member.id)
    if (
      doc.owner !== member.owner ||
      live.owner !== member.owner ||
      live.credentialsVersion !== member.credentialsVersion ||
      this.read(live).revision !== doc.revision
    )
      throw changed()
    doc.revision++
    if (doc.items.some((i) => "target" in details(i))) doc.version = 2
    if (Buffer.byteLength(JSON.stringify(doc)) > 2 * 1024 * 1024 - 1024)
      throw new PluginError("个人插件存储已满，请先移除不用的插件", 413)
    this.store.write(member.id, document.parse(doc))
    if (revoked) this.calls.safely(() => this.calls.revoke(member, revoked, !doc.items.some((i) => i.id === revoked)))
    if (revoked)
      for (const [controller, ids] of this.active.get(member.id) ?? []) {
        if (ids.has(revoked)) controller.abort()
      }
  }
  private available(m: Manifest | MarketManifest) {
    if (m.kind === "octop") return
    if (m.kind === "skill" || "target" in m) return
    const service = this.catalog.get(m.service)
    if (!service || !m.tools.every((name) => Object.hasOwn(service.tools, name)))
      throw new PluginError("服务或工具尚未登记，请核对插件清单")
    return service
  }
  private capabilities(m: ReturnType<typeof details>) {
    if (m.kind === "octop")
      return [
        {
          name: m.tools[0],
          description: m.description,
          effect: m.id === "short-link" ? ("write" as const) : ("read" as const),
        },
      ]
    if (m.kind === "builtin") return [{ name: m.tools[0], description: m.description, effect: "write" as const }]
    if (m.kind === "skill") return []
    if ("target" in m) return m.tools.map(({ name, description, effect }) => ({ name, description, effect }))
    const service = this.catalog.get(m.service)
    return m.tools.map((name) => {
      const rule = service && Object.hasOwn(service.tools, name) ? service.tools[name] : undefined
      return { name, description: rule?.description ?? "工具不可用", effect: rule?.effect ?? "write" }
    })
  }
  private targetInfo(m: ReturnType<typeof details>) {
    const t = "target" in m ? this.targets.resolve(m) : undefined
    return { targetVersion: t?.version, host: t && new URL(t.baseUrl).host, label: t?.label }
  }
  inspect(archive: string) {
    const preview = knownRelease(archive) ?? inspectArchive(archive)
    const service = this.validate(preview.manifest)
    return {
      ...preview,
      ...this.targetInfo(preview.manifest),
      service: service?.name,
      capabilities: this.capabilities(preview.manifest),
    }
  }
  private validate(m: Manifest | MarketManifest) {
    if ("target" in m && !this.targets.enabled)
      throw new PluginError("尚未开放 HTTP 插件", 400, "schemaVersion", "http_disabled")
    if ("target" in m && this.targets.registered(m.target) && !this.targets.resolve(m))
      throw new PluginError("工具与目标策略不符，请核对认证、路径和字段", 400, "tools", "target_policy")
    return this.available(m)
  }
  publish(revision: number, archive: string, digest: string) {
    const release = inspectArchive(archive)
    if (release.digest !== digest) throw changed()
    this.validate(release.manifest)
    this.market.publish(revision, { ...release, archive })
  }
  private fresh(id: string, release: Snapshot, source: "market" | "personal"): Installation {
    const { manifest: m, instructions, digest } = release
    this.validate(m)
    const selected =
      m.kind === "skill"
        ? []
        : "target" in m
          ? m.tools.filter((t) => t.effect === "read").map((t) => t.name)
          : [...m.tools]
    return { id, source, manifest: m, instructions, digest, selected, archive: source === "personal" ? release.archive : undefined }
  }
  install(
    member: Identity,
    doc: Doc,
    input: { archive: string; digest: string } | { builtin: "xiaoluban" } | { market: string; digest: string },
  ) {
    const id = randomUUID()
    let item: Installation
    if ("builtin" in input) item = { id, manifest: "xiaoluban", selected: [...builtin.tools] }
    else {
      const market = "market" in input
      const release = market
        ? this.market.current(input.market)
        : (knownRelease(input.archive) ?? inspectArchive(input.archive))
      if (!release) throw new PluginError("插件未在目录中登记", 404)
      if (release.digest !== input.digest) throw changed()
      const { manifest: m, instructions, digest } = release
      const source = market ? "market" : "personal"
      item =
        m.kind === "octop"
          ? { id, source, manifest: m.id, digest, selected: [...m.tools] }
          : this.fresh(id, { manifest: m, instructions, digest, archive: market ? undefined : input.archive }, source)
    }
    if (doc.items.some((i) => details(i).id === details(item).id))
      throw new PluginError("已安装此插件，请在列表中管理", 409)
    if (doc.items.length >= 32) throw new PluginError("个人插件最多安装 32 个")
    doc.items.push(item)
    this.save(member, doc)
    return item.id
  }
  // A second upload never replaces the active version or its grant.
  addVersion(member: Identity, doc: Doc, item: Installation, input: { archive: string; digest: string }) {
    if (typeof item.manifest === "string" || item.source === "market")
      throw new PluginError("市场插件只能由管理员发布新版本", 403)
    const release = inspectArchive(input.archive)
    if (release.digest !== input.digest || release.manifest.id !== item.manifest.id) throw changed()
    this.validate(release.manifest)
    const latest = this.versions(item)[0]!
    if (compareVersions(release.manifest.version, latest) <= 0)
      throw new PluginError("请使用高于 " + latest + " 的新版本号", 409)
    item.history = [{ ...release, archive: input.archive }, ...(item.history ?? [])]
    this.save(member, doc)
  }
  download(item: Installation, version: string) {
    const m = details(item)
    if (m.kind === "builtin") return unavailable()
    if (item.source === "market" || (m.kind === "octop" && !item.source))
      return this.market.download(m.id, version, "member")
    if (m.kind === "octop") return octopPackage(m.id, version)
    if (m.version === version) return customPackage({ ...item, manifest: m })
    const pkg = item.history?.find((p) => p.manifest.id === m.id && p.manifest.version === version)
    if (!pkg) return unavailable()
    return customPackage(pkg)
  }
  private history(item: Installation): Snapshot[] {
    if (typeof item.manifest === "string") return []
    if (item.source === "market") return this.market.history(item.manifest.id)
    return item.history ?? []
  }
  versions(item: Installation) {
    const current = details(item).version
    // Market outages must not prevent disabling or managing a local copy.
    let history: Snapshot[]
    try {
      history = this.history(item)
    } catch {
      return [current]
    }
    return [current, ...history.map((r) => r.manifest.version).filter((v) => v !== current)].sort((a, b) =>
      compareVersions(b, a),
    )
  }
  switchVersion(member: Identity, doc: Doc, item: Installation, version: string) {
    const { manifest, instructions, digest } = item
    if (typeof manifest === "string" || version === manifest.version) throw changed()
    const history = this.history(item)
    const release = history.find((r) => r.manifest.id === manifest.id && r.manifest.version === version)
    if (!release) throw new PluginError("该版本不可用，请刷新后重试", 404)
    const next = this.fresh(item.id, release, item.source ?? "personal")
    if (item.source !== "market") {
      next.history = [{ manifest, instructions, digest, archive: item.archive }, ...history.filter((r) => r !== release)]
    }
    doc.items[doc.items.indexOf(item)] = next
    this.save(member, doc, item.id)
  }
  state(member: Identity, item: Installation) {
    const m = details(item)
    let generation: string | undefined,
      status = "可启用"
    if (m.kind === "skill") generation = m.version
    else if (m.kind === "octop") {
      const release = releases.find((r) => r.manifest.id === m.id)!
      if (item.digest === release.digest && item.selected.length === 1 && item.selected[0] === m.tools[0])
        generation = release.digest
      else status = "需要重新安装"
    } else if (m.kind === "builtin") {
      const connection = this.xiao.assistantConnection(member)
      if (!connection.generation) status = "待配置"
      else if (!connection.ready) status = "上游未配置"
      else generation = connection.generation
    } else if ("target" in m) {
      const t = this.targets.resolve(m, member.owner)
      if (!t) status = "目标不可用"
      else if (
        !item.secrets?.[m.auth.field] ||
        item.endpoint !== t.endpoint ||
        !item.configVersion ||
        !item.selected.length
      )
        status = "待配置"
      else if (item.verified !== "ok" || item.policy !== t.version)
        status = item.verified === "failed" ? "连接异常" : "待检查"
      else
        generation = hash([
          member.owner,
          member.credentialsVersion,
          item.id,
          item.digest,
          t.version,
          item.configVersion,
          item.selected,
        ])
    } else {
      const service = this.catalog.get(m.service)
      if (!service?.target) status = "服务未配置"
      else if (!item.secret || item.endpoint !== service.target) status = "待配置"
      else if (
        !item.selected.length ||
        item.selected.some((t) => !m.tools.includes(t) || !Object.hasOwn(service.tools, t))
      )
        status = "工具不可用"
      else if (item.verified !== "ok") status = item.verified === "failed" ? "连接异常" : "待检查"
      else generation = service.target
    }
    const enabled =
      !!generation && item.grant?.generation === generation && item.grant.credentials === member.credentialsVersion
    return { status: enabled ? "已启用" : generation && item.disabled ? "已停用" : status, enabled, generation }
  }
  view(member: Identity, item: Installation) {
    const m = details(item)
    const service = "service" in m ? this.catalog.get(m.service) : undefined
    const t = "target" in m ? this.targets.resolve(m, member.owner) : undefined
    const httpSecret = "target" in m && !!t && item.endpoint === t.endpoint && !!item.secrets?.[m.auth.field]
    const { status, enabled, generation } = this.state(member, item)
    return {
      id: item.id,
      source: item.source ?? (m.kind === "octop" ? "market" : m.kind === "builtin" ? "builtin" : "personal"),
      manifest: m,
      instructions: item.instructions,
      selected: item.selected,
      ...this.targetInfo(m),
      ...(m.kind === "http" || m.kind === "http-skill"
        ? { targetVersion: t?.version, host: t && new URL(t.baseUrl).host }
        : {}),
      repositories: t?.github?.repositories.map((r) => ({
        name: r.name,
        write: t.identity.match === "github" && !!t.identity.allowWrites && !!r.write,
      })),
      values: item.values,
      secretFields: "target" in m ? { [m.auth.field]: httpSecret } : undefined,
      secretSet: httpSecret || (!!item.secret && !!service?.target && item.endpoint === service.target),
      service: t?.label ?? service?.name,
      credentialLabel: t ? (t.auth.scheme === "bearer" ? "个人访问令牌" : "个人 API Key") : service?.credentialLabel,
      capabilities: this.capabilities(m),
      status,
      enabled,
      canEnable: !!generation,
    }
  }
  config(member: Identity, doc: Doc, item: Installation, input: z.infer<typeof configSchema>) {
    const m = details(item)
    if ("target" in m) {
      if (
        !("credentials" in input) ||
        new Set(input.selected).size !== input.selected.length ||
        input.selected.some((n) => !m.tools.some((tool) => tool.name === n))
      )
        throw new PluginError("请检查工具选择")
      const t = this.targets.resolve(m, member.owner),
        key = m.auth.field,
        op = input.credentials[key]
      if (!op || Object.keys(input.credentials).length !== 1) throw new PluginError("请检查凭据操作")
      if (op.op === "clear") {
        delete item.secrets
        delete item.endpoint
      } else {
        if (!t) throw new PluginError("目标不可用")
        if (t.github) {
          const repo = t.github.repositories.find((r) => r.name === input.values.repository)
          if (!repo) throw new PluginError("请选择本人已获准的私有仓库")
          if (
            m.tools.some((tool) => input.selected.includes(tool.name) && tool.effect === "write") &&
            (!repo.write || t.identity.match !== "github" || !t.identity.allowWrites)
          )
            throw new PluginError("当前仓库仅允许查询", 400, "selected", "write_denied")
        }
        if (op.op === "replace") {
          if (input.targetVersion !== t.version) throw changed()
          item.secrets = { [key]: op.value }
          item.endpoint = t.endpoint
        } else if (item.endpoint !== t.endpoint || !item.secrets?.[key]) throw new PluginError("请重新填写本人凭据")
        item.values = valuesFor(m.fields, input.values, true)
      }
      item.configVersion = randomUUID()
      delete item.policy
    } else {
      if (
        !("credential" in input) ||
        !("service" in m) ||
        new Set(input.selected).size !== input.selected.length ||
        input.selected.some((t) => !m.tools.includes(t))
      )
        throw new PluginError("请检查工具选择")
      const target = this.catalog.get(m.service)?.target
      if (input.credential === "clear") {
        delete item.secret
        delete item.endpoint
      } else if (!target) throw new PluginError("服务尚未配置")
      else if (input.credential !== "keep") {
        item.secret = input.credential.replace
        item.endpoint = target
      } else if (!item.secret || target !== item.endpoint) throw new PluginError("请填写当前服务的访问令牌")
    }
    item.selected = input.selected
    delete item.verified
    delete item.grant
    delete item.disabled
    this.save(member, doc, item.id)
  }
  async check(member: Identity, doc: Doc, item: Installation, valid: () => void) {
    let id: string | undefined
    this.calls.safely(() => {
      id = this.calls.begin(member, item, "identity", "check", "read")
    })
    let success = false
    try {
      const reason = await this.verify(member, doc, item, valid)
      success = !reason
      return reason
    } finally {
      if (id)
        this.calls.safely(() =>
          this.calls.change(member, id!, success ? "ok" : "failed", success ? undefined : "identity_failed"),
        )
    }
  }
  private async verify(member: Identity, doc: Doc, item: Installation, valid: () => void) {
    const m = details(item)
    if ("target" in m) {
      const target = this.targets.resolve(m, member.owner)
      if (!target || item.endpoint !== target.endpoint || !item.secrets?.[m.auth.field] || !item.configVersion)
        throw new PluginError("请先完成服务配置")
      const watch = this.watch(member.id, [item])
      const check = () => {
        valid()
        if (this.read(member).revision !== doc.revision) throw changed()
      }
      let failure: string | undefined
      try {
        await executeHttp({
          member,
          item,
          manifest: m,
          targets: this.targets,
          target,
          scope: { memberId: member.id, signal: watch.signal, check },
        })
      } catch (e) {
        failure = e instanceof UpstreamError ? e.message : "未能核对本人身份、租户或工具权限，请检查凭据和连接。"
      } finally {
        watch.close()
      }
      check()
      if (this.targets.resolve(m, member.owner)?.version !== target.version) throw changed()
      item.policy = target.version
      item.verified = failure ? "failed" : "ok"
      if (failure) delete item.grant
      this.save(member, doc, failure ? item.id : undefined)
      return failure
    }
    if (!("service" in m)) throw new PluginError("此插件无需连接检查")
    const service = this.available(m)
    if (!service?.target || !item.secret || item.endpoint !== service.target) throw new PluginError("请先完成服务配置")
    const signal = AbortSignal.timeout(10000)
    const check = () => {
      valid()
      signal.throwIfAborted()
      if (this.read(member).revision !== doc.revision) throw changed()
    }
    let failure: PluginError | undefined
    try {
      const provider = await openMcp(
        service,
        { memberId: member.id, signal, check },
        item.secret,
        "inspect",
        "1",
        item.selected,
        () => true,
      )
      await provider.close?.()
    } catch (error) {
      failure = error instanceof PluginError ? error : new PluginError("连接检查失败，请核对个人令牌和服务状态")
    }
    valid()
    item.verified = failure ? "failed" : "ok"
    if (failure) delete item.grant
    this.save(member, doc, failure ? item.id : undefined)
    return failure?.message
  }
  toggle(member: Identity, doc: Doc, item: Installation, enabled: boolean) {
    if (enabled) {
      const { generation } = this.state(member, item)
      if (!generation) throw new PluginError("请先完成配置和连接检查")
      item.grant = { version: randomUUID(), generation, credentials: member.credentialsVersion }
    } else delete item.grant
    item.disabled = !enabled
    this.save(member, doc, item.id)
  }
  remove(member: Identity, doc: Doc, item: Installation) {
    doc.items = doc.items.filter((i) => i.id !== item.id)
    this.save(member, doc, item.id)
  }
}
