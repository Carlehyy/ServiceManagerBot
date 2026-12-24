import { createServer } from "node:https"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { once } from "node:events"
import type { AuthService } from "../../src/admin/auth.js"
import { HttpTargets } from "../../src/integrations/plugins/http-targets.js"

// Local-only synthetic GitHub. No public backend accepts the fixture network.
export async function githubFixture(base: string, auth: AuthService, ids: number[], cert: string, key: string) {
  const policy = JSON.parse(readFileSync("examples/personal-plugins/github-targets.example.json", "utf8"))
  const target = policy.targets.github
  const actors = ids.map((id, i) => {
    const [username, createdAt] = JSON.parse(auth.pluginIdentity(id)!.owner)
    const login = "fixture-" + i
    const owner = { login, id: 10001 + i }
    const repo = {
      id: 20001 + i,
      owner,
      name: "demo.private",
      private: true,
      archived: false,
      updated_at: "2026-01-01",
    }
    const root = "/repos/" + login + "/" + repo.name
    const issue = (number: number, title: string, body: string | null) => ({
      id: number + 100,
      number,
      title,
      body,
      state: "open",
      user: owner,
      updated_at: repo.updated_at,
      repository_url: "https://api.github.com" + root,
    })
    const rows = [issue(1, "only-member-" + i, null)]
    return {
      owner,
      root,
      repo,
      rows,
      issue,
      entry: {
        username,
        createdAt,
        login,
        subject: String(owner.id),
        repositories: [{ name: repo.name, id: String(repo.id), write: i === 0 }],
      },
    }
  })
  let comments = 0
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
    const actor = actors.find((_, i) => req.headers.authorization === "Bearer offline-github-" + i)
    const reply = (data: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(data))
    }
    if (!actor) return reply({}, 401)
    const { owner, root, repo, rows, issue } = actor
    const url = new URL(req.url!, "https://localhost"),
      path = url.pathname
    if (path === "/user") return reply(owner)
    if (path === root) return reply(repo)
    if (path === "/user/repos") return reply([repo, { ...repo, id: 30303, name: "not-allowed" }])
    if (!path.startsWith(root + "/")) return reply({}, 404)
    const part = path.slice(root.length)
    const row = rows.find((r) => r.number === Number(part.split("/")[2]))
    if (req.method === "POST") {
      if (!actor.entry.repositories[0]!.write) return reply({}, 403)
      let raw = ""
      for await (const chunk of req) raw += chunk
      const input = JSON.parse(raw)
      if (part === "/issues") {
        const created = issue(rows.length + 1, input.title, input.body ?? null)
        rows.push(created)
        return reply(created, 201)
      }
      if (row && part.endsWith("/comments"))
        return reply({ id: ++comments, user: owner, issue_url: row.repository_url + "/issues/" + row.number }, 201)
    }
    if (part === "/pulls") return reply([{ ...issue(42, "PR only", null), base: { repo } }])
    if (part === "/issues") {
      const page = Number(url.searchParams.get("page") ?? 1),
        n = Number(url.searchParams.get("per_page") ?? 5)
      const list = [...rows, { ...issue(42, "PR only", null), pull_request: {} }]
      if (page * n < list.length) res.setHeader("Link", '<https://api.github.com/>; rel="next"')
      return reply(list.slice((page - 1) * n, page * n))
    }
    return row ? reply(row) : reply({}, 404)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw Error("fixture unavailable")
  Object.assign(target, { network: "fixture", baseUrl: "https://127.0.0.1:" + address.port })
  target.identity = { match: "github", allowWrites: true, allowIssueBody: true, directory: actors.map((a) => a.entry) }
  const file = join(base, "fixture-targets.json")
  writeFileSync(file, JSON.stringify(policy))
  return { targets: new HttpTargets(true, file, [address.port], base), close: () => server.close() }
}
