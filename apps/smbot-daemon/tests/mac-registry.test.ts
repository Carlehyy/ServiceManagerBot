import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import { expect, it, vi } from "vitest"
import { openIndex, packageList } from "../src/mac-registry.js"

const upstream = vi.hoisted(() => vi.fn())
vi.mock("node:https", async original => ({
  ...await original<typeof import("node:https")>(), get: upstream,
}))

it("依赖请求只允许包名与版本，拒绝链接、路径、选项和多余输入", () => {
  expect(packageList("npm", ["@demo/foo@1.2.3-beta", "bar"]).specs).toHaveLength(2)
  expect(packageList("pip", ["my_package==1.2.3"]).manager).toBe("pip")
  for (const value of ["--prefix", "file:../shared", "git+ssh://host", "name \n", "x@1@2", "https://invalid", ".", "@/path", "x/..", "x@1;id"]) {
    expect(() => packageList("npm", [value])).toThrow()
    expect(() => packageList("pip", [value])).toThrow()
  }
  expect(() => packageList("pip", ["-i"])).toThrow()
  expect(() => packageList("npm", Array(17).fill("a"))).toThrow()
  expect(() => packageList("other", ["pkg"])).toThrow()
})

it.each(["npm", "pip"] as const)("本机 %s 索引只转发已校验的来源，关闭后不可复用", async manager => {
  const npm = manager === "npm"
  const file = npm ? "https://registry.npmjs.org/demo/-/demo-1.tgz" :
    "https://files.pythonhosted.org/packages/aa/bb/cc/demo-1-py3-none-any.whl"
  const urls = [file, "https://127.0.0.1/demo.whl", file.replace("https:", "http:"),
    file.replace("org/", "org@elsewhere/"), file + "?other=1", file.replace("demo-", "../demo-")]
  const index = npm ? { versions: Object.fromEntries(urls.map((tarball, n) => [String(n), { dist: { tarball, integrity: "sha512-test" } }])) }
    : { files: urls.map(url => ({ url, hashes: { sha256: "a".repeat(64) } })) }
  upstream.mockReset().mockImplementation((url, _opts, cb) => {
    const res = Readable.from([Buffer.from(url === file ? "artifact" : JSON.stringify(index))])
    cb(Object.assign(res, { statusCode: 200 }))
    return new EventEmitter()
  })
  const abort = new AbortController()
  const { url } = await openIndex(manager, {}, abort.signal)
  try {
    expect((await fetch(new URL("/demo", url))).status).toBe(403)
    expect((await fetch(url + "demo", { method: "POST" })).status).toBe(403)
    expect((await fetch(url + "https%3A%2F%2Finvalid")).status).toBe(404)
    expect(upstream).not.toHaveBeenCalled()
    const body = await (await fetch(url + "demo")).text()
    expect(body).not.toContain("https://")
    const links = body.match(/http:\/\/127\.0\.0\.1[^"#]+/g)
    expect(links).toHaveLength(1)
    expect(await (await fetch(links![0]!)).text()).toBe("artifact")
    expect(upstream.mock.calls.map(a => a[0])).toEqual([
      npm ? "https://registry.npmjs.org/demo" : "https://pypi.org/simple/demo/", file,
    ])
  } finally { abort.abort() }
  await expect(fetch(url + "demo")).rejects.toThrow()
})

it("上游重定向不能改变请求目标", async () => {
  upstream.mockReset().mockImplementation((_url, _opts, cb) => {
    const res = Readable.from([])
    cb(Object.assign(res, { statusCode: 302, headers: { location: "http://127.0.0.1/" } }))
    return new EventEmitter()
  })
  const abort = new AbortController()
  const { url } = await openIndex("npm", {}, abort.signal)
  try {
    expect((await fetch(url + "demo")).status).toBe(404)
    expect(upstream).toHaveBeenCalledTimes(1)
  } finally { abort.abort() }
})
