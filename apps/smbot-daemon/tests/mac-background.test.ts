import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { macBackground } from "../src/mac-background.js"
import { macProxyEnv } from "../src/mac-proxy.js"

const settings = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.office.test
    1 : 10.0.0.0/8
  }
  HTTPEnable : 1
  HTTPPort : 7891
  HTTPProxy : localhost
  HTTPSEnable : 1
  HTTPSPort : 7892
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSProxy : ::1
  SOCKSPort : 1080
}`

it("LaunchAgent 没有 shell 变量时跟随静态系统代理，保留回环和例外", () => {
  const env = macProxyEnv({}, settings)
  expect(env).toMatchObject({ http_proxy:"http://localhost:7891", HTTP_PROXY:"http://localhost:7891",
    HTTPS_PROXY:"http://127.0.0.1:7892", https_proxy:"http://127.0.0.1:7892" })
  expect(env.no_proxy).toBe(env.NO_PROXY)
  expect(env.NO_PROXY?.split(",")).toEqual(expect.arrayContaining(["localhost","127.0.0.1","::1",".office.test","10.0.0.0/8"]))
  expect(env.ALL_PROXY).toBeUndefined()
  expect(macProxyEnv({}, settings.replace("HTTPEnable : 1","HTTPEnable : 0").replace("HTTPSEnable : 1","HTTPSEnable : 0")).ALL_PROXY)
    .toBe("socks5h://[::1]:1080")
})

it("显式环境优先，不覆盖禁用值，不解释 PAC、错误地址或越界端口", () => {
  const local = { https_proxy:"http://localhost:8118", HTTP_PROXY:"", NO_PROXY:"internal.test" }
  expect(macProxyEnv(local,settings)).toMatchObject({ HTTPS_PROXY:local.https_proxy,http_proxy:"" })
  expect(macProxyEnv(local,settings).no_proxy).toContain("internal.test")
  expect(macProxyEnv({ALL_PROXY:"socks5://localhost:8123"},settings).HTTPS_PROXY).toBeUndefined()
  expect(macProxyEnv({},settings+"\n  ProxyAutoConfigEnable : 1").HTTP_PROXY).toBeUndefined()
  expect(macProxyEnv({},settings.replace("7892","65536")).HTTPS_PROXY).toBeUndefined()
  expect(macProxyEnv({},settings.replace("localhost","user@host.test/path")).HTTP_PROXY).toBeUndefined()
})

it.runIf(process.platform === "darwin")("后台子进程可用工作目录、工具与临时目录，不能访问其他会话、用户文件或 GUI 命令", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(),"mac-acp-")))
  const cwd=join(base,'项目 " 目录'), daemon=join(base,"daemon"), home=join(daemon,"one"), other=join(daemon,"two")
  try {
    for(const d of [cwd,daemon,home,other]) mkdirSync(d,{mode:0o700})
    const personal=join(base,"personal")
    writeFileSync(personal,"private")
    writeFileSync(join(other,"data"),"other")
    symlinkSync(personal,join(cwd,"link"))
    const code = `
      const fs=require("fs"), cp=require("child_process"), path=require("path")
      const [p,other] = process.argv.slice(1)
      const deny = f => { try { f() } catch(e){ if(e.code==="EPERM" || e.code==="EACCES")return }; throw Error("unexpected access") }
      for(const f of [p,other,"link"]) {
        deny(()=>fs.readFileSync(f));deny(()=>fs.writeFileSync(f,"changed"))
      }
      for(const command of ["/usr/bin/open","/usr/bin/osascript"])
        deny(()=>cp.execFileSync(command,["--smbot-invalid-option"],{input:""}))
      fs.writeFileSync(path.join(process.env.HOME,"state"),"ok")
      if(!fs.readdirSync(process.env.HOME).includes("state") || fs.readFileSync(path.join(process.env.HOME,"state"),"utf8")!=="ok") throw Error("unreadable state")
      fs.writeFileSync(path.join(process.env.TMPDIR,"temp"),"ok")
      const socket=path.join(process.env.TMPDIR,"znr-"+require("crypto").randomUUID()+".sock")
      const server=require("node:net").createServer()
      server.listen(socket,()=>server.close())
      const script = "cat <<'END'\\nprivate shell input\\nEND"
      if(cp.execFileSync("/bin/zsh",["-fc",script],{encoding:"utf8"}).trim()!=="private shell input") throw Error("heredoc")
      fs.writeFileSync("result",cp.execFileSync(process.execPath,["-e","process.stdout.write('ok')"]))
    `
    const run=await macBackground({file:process.execPath,args:["-e",code,personal,join(other,"data")],env:{}}, {daemon,home,cwd,probe:false})
    try {
      const result=spawnSync(run.launch.file,run.launch.args,{cwd,env:run.launch.env,encoding:"utf8",timeout:4500})
      expect(result.status,result.stderr).toBe(0)
      expect(readFileSync(join(cwd,"result"),"utf8")).toBe("ok")
      expect(readFileSync(join(home,"state"),"utf8")).toBe("ok")
      expect(readFileSync(personal,"utf8")).toBe("private")
      expect(run.launch.env.SMBOT_DAEMON_HOME).toBeUndefined()
    } finally {run.release()}
    await expect(macBackground({file:process.execPath,args:[],env:{}},{daemon,home,cwd:other,probe:false})).rejects.toThrow()
    const test=await macBackground({file:process.execPath,args:["-e","require('fs').writeFileSync('probe','x')"],env:{}},{daemon,home,cwd,probe:true})
    try {
      expect(spawnSync(test.launch.file,test.launch.args,{cwd,env:test.launch.env}).status).not.toBe(0)
      expect(existsSync(join(cwd,"probe"))).toBe(false)
    } finally {test.release()}
  } finally {rmSync(base,{recursive:true,force:true})}
})

it.runIf(process.platform === "darwin").each(["codex","zcode","deepseek"] as const)(
  "真实启动链对 %s 自定义 CLI 使用私有 HOME，探测不能修改项目", async preset => {
    const { StreamManager, createRuntimeLauncher } = await import("../src/streams.js")
    const { silentLogger } = await import("../src/log.js")
    const { vi } = await import("vitest")
    const base = realpathSync(mkdtempSync(join(tmpdir(),"acp-runtime-")))
    const daemon = join(base,"daemon"), cwd = join(base,"work"), file=join(cwd,"fake.mjs")
    for (const dir of [daemon,cwd]) mkdirSync(dir,{mode:0o700})
    const output: string[] = []
    const manager = new StreamManager({
      daemonHome:daemon, log:silentLogger,
      launch:createRuntimeLauncher({ home:daemon,log:silentLogger,runner:async () => {throw Error("unexpected")} }),
      sink:{ spawned(){},stderr(){},exit(){},failed(){ output.push("failed") },stdout(_,line){output.push(line)} },
    })
    try {
      for (const name of ["CODEX_HOME","DSH_HOME","ZCODE_HOME"]) vi.stubEnv(name,join(base,"personal"))
      vi.stubEnv("CODEX_CONFIG", undefined)
      vi.stubEnv("CODEX_THREAD_ID","personal")
      vi.stubEnv("SMBOT_ACP_"+preset.toUpperCase(),file)
      writeFileSync(file,`#!${process.execPath}
import fs from "node:fs"
if(process.env.CODEX_THREAD_ID || process.env.SMBOT_DAEMON_HOME || process.env.NO_BROWSER!=="1") process.exit(1)
const bundle=process.argv.indexOf("--bundle")
if(process.env.DSH_HOME) {
  if(bundle<0) process.exit(2)
  for (const file of ["package.json","runtime.yml"]) fs.readFileSync(process.argv[bundle+1]+"/"+file)
}
let written=true
try {fs.writeFileSync("file","test")} catch {written=false}
console.log(JSON.stringify({home:process.env.HOME,written}))`,{mode:0o700})
      for(const probe of [true,false]) {
        manager.open({streamId:"test",probe,preset,cwd})
        await vi.waitFor(()=>expect(manager.size).toBe(0),{timeout:3500})
        const item=JSON.parse(output.shift()!)
        expect(item.home.startsWith(join(daemon,"agent-tmp")+"/")).toBe(true)
        expect(item.written).toBe(!probe)
        await vi.waitFor(()=>expect(existsSync(item.home)).toBe(false))
      }
    } finally {
      manager.closeAll("done")
      vi.unstubAllEnvs()
      rmSync(base,{recursive:true,force:true,maxRetries:3})
    }
  })

it.runIf(process.platform === "darwin")("异常退出只删除本进程私有临时目录的短链接，忽略已被替换的目标", async () => {
  const { macTempAlias, recoverAgentInputs } = await import("../src/background.js")
  const { silentLogger } = await import("../src/log.js")
  const { lstatSync, unlinkSync } = await import("node:fs")
  const base = mkdtempSync(join(tmpdir(),"mac-alias-"))
  const parent = join(base, "agent-tmp")
  mkdirSync(parent)
  const dir = mkdtempSync(join(parent, "smbot-acp-99999999-"))
  const replaced = mkdtempSync(join(parent, "smbot-acp-99999999-"))
  const alias = macTempAlias(replaced)
  symlinkSync(dir, macTempAlias(dir))
  symlinkSync(base, alias)
  try {
    await recoverAgentInputs(base,silentLogger)
    expect(lstatSync(macTempAlias(dir),{throwIfNoEntry:false})).toBeUndefined()
    expect(realpathSync(alias)).toBe(realpathSync(base))
  } finally {
    unlinkSync(alias)
    rmSync(base,{recursive:true,force:true})
  }
})

it.runIf(process.platform === "darwin")("DeepSeek 按调用保留只读和工作区边界，不给命令访问个人或会话目录的权限", async () => {
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  const { prepareLaunch } = await import("../src/session-guards.js")
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mac-dsh-")))
  const daemon = join(base, "daemon"), cwd = join(base, "workspace"), source = join(base, "profile")
  for (const dir of [daemon, cwd, source]) mkdirSync(dir, { mode: 0o700 })
  writeFileSync(join(source, "cordis.patch.yml"), JSON.stringify([
    { id:"agent-default-model", config:{provider:"example",model:"example"} },
  ]))
  const probe = await prepareLaunch("deepseek", {
    file:process.execPath, args:[], env:{DSH_HOME:source}, dshDesktopCli:process.execPath, macHome:daemon,
  }, AbortSignal.timeout(5000), false, undefined, daemon)
  const runtime = await macBackground(probe.launch, { home:probe.home!, daemon, cwd, probe:false })
  try {
    const local = runtime.launch.env.DSH_HOME!
    const patches = JSON.parse(readFileSync(join(local, "profiles/acp/cordis.patch.yml"), "utf8"))
    const runner = patches.find((p: { id:string }) => p.id === "sandbox")?.config.runnerCommand
    expect(runner).toBeDefined()
    const args = ["--ro-bind","/","/","--dev","/dev","--unshare-pid","--proc","/proc","--die-with-parent"]
    const workspace = ["--tmpfs","/tmp","--bind",cwd,cwd]
    const run = (mounts:string[], command:string) => promisify(execFile)(runtime.launch.file, [
      ...runtime.launch.args.slice(0, -3), ...runner, ...args, ...mounts, "--", "/bin/sh", "-c", command,
    ], {cwd, env:runtime.launch.env,timeout:4000})
    await run(workspace,"echo allowed > output")
    expect((await run([], "cat output")).stdout).toBe("allowed\n")
    await expect(run([], "touch forbidden")).rejects.toThrow()
    await expect(run([...workspace, "--bind", source,source], "touch forbidden")).rejects.toThrow()
    await expect(run(workspace, "cat '"+join(local, "profiles/acp/cordis.patch.yml")+"'")).rejects.toThrow()
    expect(existsSync(join(cwd,"forbidden"))).toBe(false)
  } finally {
    runtime.release()
    probe.release()
    rmSync(base,{recursive:true,force:true,maxRetries:3})
  }
})

it.runIf(process.platform === "darwin")("Codex 的临时目录有真实路径，工作区终端可以执行命令但不能越界或获取凭据", async () => {
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  const { prepareLaunch } = await import("../src/session-guards.js")
  const { vi } = await import("vitest")
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mac-codex-")))
  const daemon = join(base, "daemon"), cwd = join(base, "workspace"), source = join(base, "personal")
  const storage = join(daemon, "session")
  for (const dir of [daemon, cwd, source, storage, join(cwd, ".git"), join(cwd, ".codex")])
    mkdirSync(dir, { mode: 0o700 })
  const file = join(source, "config.toml")
  writeFileSync(file, 'sandbox_mode = "workspace-write"')
  writeFileSync(join(source, "auth.json"), "{}")
  symlinkSync(source, join(cwd, "outside"))
  vi.stubEnv("CODEX_CONFIG", undefined)
  const launch = { file: process.execPath, args: [], macHome: daemon, env: { CODEX_HOME: source } }
  let active = false
  const setup = async (probe = false) => {
    const ready = await prepareLaunch("codex", launch, AbortSignal.timeout(5000), probe, storage, daemon)
    try {
      const run = await macBackground(ready.launch, { daemon, cwd, home: ready.home!, probe, codexActive: () => active })
      return { ...run.launch, close() { run.release(); ready.release() } }
    } catch (err) { ready.release(); throw err }
  }
  try {
    const run = await setup()
    let scratch = "", closed = false
    try {
      scratch = run.env.TMPDIR!
      expect(realpathSync(scratch)).toBe(scratch)
      const settings = JSON.parse(run.env.CODEX_CONFIG!)
      expect(settings.sandbox_mode).toBeUndefined()
      const mcp = settings.mcp_servers.smbot_workspace
      const request = async (command: string) => {
        const message = JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
          params: { name: "workspace_shell", arguments: { command } } })
        const script = "const child=require('node:child_process').spawn(process.argv[1],process.argv.slice(2));" +
          "child.stdout.pipe(process.stdout);child.stdin.write(" + JSON.stringify(message + "\n") + ");" +
          "child.stdout.once('data',()=>child.stdin.end())"
        const { stdout } = await promisify(execFile)(run.file, [...run.args, "-e", script, mcp.command, ...mcp.args],
          { cwd, env: run.env, timeout: 6000 })
        return JSON.parse(stdout).result
      }
      expect((await request("touch inactive")).isError).toBe(true)
      expect(existsSync(join(cwd, "inactive"))).toBe(false)
      active = true
      const ok = await request("printf 'hello' > result && cat result && printf done >&2")
      expect(ok.isError).toBe(false)
      expect(ok.content[0].text).toContain("hello")
      expect(ok.content[0].text).toContain("done")
      expect(readFileSync(join(cwd,"result"), "utf8")).toBe("hello")
      for (const command of ["touch ../escape", "cat outside/auth.json", "touch .git/config", "touch .codex/config.toml",
        "cat '" + run.env.CODEX_HOME + "/auth.json'", "test -n \"$CODEX_HOME$SMBOT_DAEMON_HOME\"",
        "/usr/bin/open --smbot-invalid-option", "exit 9"]) expect((await request(command)).isError, command).toBe(true)
      expect(existsSync(join(base, "escape"))).toBe(false)
      expect((await request("exit 7")).content[0].text).toContain("Exit code 7")
      const { createServer } = await import("node:net")
      let accepted = false
      const server = createServer(socket => { accepted = true; socket.end() })
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      try {
        const addr = server.address()
        if (!addr || typeof addr === "string") throw Error("No port")
        expect((await request("/usr/bin/nc -z -w 1 127.0.0.1 " + addr.port)).isError).toBe(true)
        expect(accepted).toBe(false)
      } finally { server.close() }
      const pending = request("echo $$ > pid; sleep 20; touch leaked")
      await vi.waitFor(() => expect(existsSync(join(cwd, "pid"))).toBe(true), { timeout: 2600 })
      const pid = Number(readFileSync(join(cwd, "pid"), "utf8"))
      expect(pid).toBeGreaterThan(1)
      run.close(); closed = true
      expect((await pending).isError).toBe(true)
      await vi.waitFor(() => expect(() => process.kill(-pid, 0)).toThrow())
      expect(existsSync(join(cwd, "leaked"))).toBe(false)
    } finally { if (!closed) run.close() }
    await vi.waitFor(() => expect(existsSync(scratch)).toBe(false))
    for (const cfg of ['sandbox_mode = "read-only"', 'approval_policy = "untrusted"', 'default_permissions = "locked"']) {
      writeFileSync(file, cfg)
      const restricted = await setup()
      try { expect(restricted.env.CODEX_CONFIG).not.toContain("smbot_workspace") }
      finally { restricted.close() }
    }
    writeFileSync(file, 'sandbox_mode = "workspace-write"')
    const probe = await setup(true)
    try { expect(probe.env.CODEX_CONFIG).not.toContain("smbot_workspace") }
    finally { probe.close() }
  } finally {
    vi.unstubAllEnvs()
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  }
}, 20000)
