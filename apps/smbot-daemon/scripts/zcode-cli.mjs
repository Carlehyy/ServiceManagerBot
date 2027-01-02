// Build an independent Apache-2.0 CLI. No changes to installed executables.
import { build } from "esbuild"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdtempSync, rmSync, copyFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, resolve, join } from "node:path"
import { serialize } from "node:v8"
import { gzipSync } from "node:zlib"

const revision = "82a618d43999f50b22115cfba5d602ec2c6b9e8b"
const upstream = resolve(process.argv[2]),
  folder = resolve("apps/smbot-daemon/zcode-cli")
const read = (file) => readFileSync(file, "utf8")
if (execFileSync("git", ["rev-parse", "HEAD"], { cwd: upstream, encoding: "utf8" }).trim() !== revision)
  throw Error("Unsupported ZCode checkout")
const packages = join(upstream, "apps/zcode-cli/packages")
const entry = resolve("apps/smbot-daemon/src/live/zcode-terminal.ts")
execFileSync(process.execPath, ["scripts/generate-libs.mjs"], { cwd: join(packages, "dynamic-workflow") })
const alias = new Map()
for (const dir of [packages, join(upstream, "packages")]) {
  for (const name of readdirSync(dir)) {
    const root = join(dir, name)
    if (!existsSync(join(root, "package.json"))) continue
    const m = JSON.parse(read(join(root, "package.json")))
    if (m.name === "@zcode/tui") continue
    for (const [key, value] of Object.entries(m.exports ?? { ".": m.main })) {
      const file = typeof value === "string" ? value : (value?.import ?? value?.default)
      if (typeof file !== "string" || key.includes("*")) continue
      const src = resolve(root, file.replace("./dist/", "./src/").replace(/\.js$/, ".ts"))
      alias.set(m.name + (key === "." ? "" : key.slice(1)), existsSync(src) ? src : resolve(root, file))
    }
  }
}
const applied = new Set()
const files = {}
const base = {
  bundle: true,
  write: false,
  platform: "node",
  target: "node22",
  minify: true,
  keepNames: true,
  legalComments: "inline",
  plugins: [
    {
      name: "smbot-terminal",
      setup(b) {
        b.onResolve({ filter: /^@zcode\// }, (a) => (alias.has(a.path) ? { path: alias.get(a.path) } : undefined))
        b.onResolve({ filter: /^smbot-terminal$/ }, () => ({ path: entry }))
        b.onLoad({ filter: /\/tui\/src\/app\.tsx$/ }, ({ path }) => {
          applied.add(basename(path))
          const source = read(path)
          const marker = "    resolveSubmittedText,\n    resolveSubmittedModel:"
          if (source.split(marker).length !== 2) throw Error("Review ZCode local submit controller")
          const start = source.indexOf(marker)
          const hook = "    setDraftValue,"
          if (!source.slice(start).includes(hook)) throw Error("Missing editor reset")
          // OpenTUI can batch a paste and Enter into one render. Clearing
          // identical React state alone can leave the submitted text in the
          // native buffer. Only local submits use this callback.
          return {
            loader: "tsx",
            contents:
              source.slice(0, start) +
              source.slice(start).replace(
                hook,
                `    setDraftValue(value) {
      if (value==="" && options.submitPrompt.smbot && inputEditorRef.current?.plainText)
        inputEditorRef.current.setText("");
      setDraftValue(value);
    },`,
              ),
          }
        })
        b.onLoad({ filter: /\/bootstrap\/src\/app\/session-facade\.ts$/ }, ({ path }) => {
          applied.add(basename(path))
          const source = read(path)
          const marker = "    getModel: () => formatLegacyRuntimeModelValue("
          if (source.split(marker).length !== 2) throw Error("Review ZCode resume API")
          return {
            loader: "ts",
            contents: source.replace(marker, "    smbotResume: () => deps.prepareResume(),\n" + marker),
          }
        })
        b.onLoad(
          { filter: /\/(cli|tui)\/src\/(tui-prompt-handler|prompt-command|app-submit-controller|app-events)\.ts$/ },
          ({ path }) => {
            applied.add(basename(path))
            let contents = read(path)
            function replace(before, after) {
              if (contents.split(before).length !== 2) throw Error("Review upstream change in " + path)
              contents = contents.replace(before, () => after)
            }
            if (path.endsWith("/tui-prompt-handler.ts")) {
              contents = 'import {attachTerminal} from "smbot-terminal";\n' + contents
              replace(
                "  const createApp = async (request:",
                "  const workspaces=new WeakMap();\n  const createApp = async (request:",
              )
              replace(
                "    return createdApp;",
                "    workspaces.set(createdApp, workingDirectory);\n    return createdApp;",
              )
              replace(
                "  submitPrompt.sendInput = async",
                `  const terminalUi = {stop:()=>false};
  submitPrompt.smbot=terminalUi;
  const bridge=attachTerminal(require("node:path").resolve(__dirname,"../settings.sock"),
    ()=>app,()=>workspaces.get(app),terminalUi);
  submitPrompt.sendInput = async`,
              )
              replace(
                "await activeApp.sendInput(input, options);",
                `await activeApp.sendInput(input,
          bridge.enabled() && options?.expectedTurnId && options.delivery==="auto" && !options.queueDelivery &&
          !input?.attachments?.length && !(typeof input==="string"?input:input.text)?.trimStart().startsWith("/")
          ? {...options,queueDelivery:"guide"} : options);`,
              )
              replace(
                "  submitPrompt.close = async () => {",
                "  submitPrompt.close = async () => {\n    bridge.close();",
              )
            } else if (path.endsWith("/prompt-command.ts")) {
              contents = 'import {attachTerminal} from "smbot-terminal";\n' + contents
              replace(
                "  const closeApp = async (): Promise<void> => {",
                `  let bridge;
  const closeApp = async (): Promise<void> => {
    bridge?.close();`,
              )
              replace(
                "    traceId = app.traceId;",
                `    bridge=attachTerminal(require("node:path").resolve(__dirname,"../settings.sock"),
      ()=>app,()=>workingDirectory,{stop:()=>{abortController.abort();return true}});
    traceId = app.traceId;`,
              )
            } else if (path.endsWith("/app-submit-controller.ts")) {
              replace(
                "  return React.useCallback(",
                `  const terminal=input.options.submitPrompt.smbot;
  React.useLayoutEffect(()=>{
    if(!terminal)return;
    terminal.start=(text,inputId)=>{
      if(input.busy || input.turnRef.current) return false;
      // Never read or clear the local editor or attachments on remote submit.
      void submitIdleTurn({...input,text,draftAttachments:[],options:{...input.options,
          submitPrompt:(value,options)=>input.options.submitPrompt(value,{...options,inputId})},setDraftValue:()=>{},
        setDraftAttachments:()=>{},setSelection:()=>{},setSlashSelection:()=>{}});
      return true;
    };
    terminal.stop=()=>{
      const task=input.turnRef.current;
      if(!task || task.signal.aborted)return false;
      task.abort();
      return true;
    };
    return ()=>{delete terminal.start;terminal.stop=()=>false};
  },[input,terminal]);
  return React.useCallback(`,
              )
            } else {
              contents = 'import {redactSensitivePromptForTranscript} from "./app-submit.js";\n' + contents
              replace(
                "    case SessionEventType.TurnSteerDrained:",
                `    case SessionEventType.TurnSteerDrained: {
      const messages=Array.isArray(payload.drainedInputs)?payload.drainedInputs.filter(row=>
        row.delivery==="guide" && typeof row.messageId==="string" && typeof row.text==="string"):[];
      if(messages.length)handlers.setMessages(current=>{
        const known=new Set(current.map(m=>m.id));
        return [...current,...messages.filter(m=>!known.has(m.messageId)).map(m=>({
          id:m.messageId,role:"user",content:redactSensitivePromptForTranscript(m.text)
        }))];
      });
      applyTurnSteerFinishedEvent(payload, handlers.setQueuedInputs);
      break;
    }`,
              )
            }
            return { contents, loader: "ts" }
          },
        )
      },
    },
  ],
}
for (const [name, opts] of [
  [
    "zcode.cjs",
    {
      entryPoints: [join(packages, "cli/src/main.ts")],
      format: "cjs",

      external: ["@zcode/tui", "playwright-core", "koffi", "@napi-rs/keyring"],
      define: { __CLI_VERSION__: '"0.18.4"' },
    },
  ],
  [
    "node_modules/@zcode/tui/index.js",
    {
      entryPoints: [join(packages, "tui/src/index.ts")],
      format: "esm",
      external: Object.keys(JSON.parse(read(join(packages, "tui/package.json"))).dependencies).filter(
        (name) => !name.startsWith("@zcode/"),
      ),
    },
  ],
]) {
  const result = await build({
    ...base,
    banner: {
      js:
        "// ZCode 0.18.4 modified by SMBot for local session collaboration. See NOTICE.md." +
        (name === "zcode.cjs" ? "\nif(process.versions.electron) delete process.env.ELECTRON_RUN_AS_NODE;" : ""),
    },
    ...opts,
  })
  files[name] = Buffer.from(result.outputFiles[0].contents)
}
files["node_modules/@zcode/tui/package.json"] = Buffer.from('{"name":"@zcode/tui","type":"module","main":"index.js"}')
files["provider/zcode-builtin.json"] = readFileSync(join(upstream, "config/provider/zcode-builtin.json"))
for (const name of ["LICENSE", "NOTICE.md", "THIRD-PARTY-NOTICES.md"]) files[name] = readFileSync(join(upstream, name))
files["CHANGES.txt"] = Buffer.from(
  "ZCode source https://github.com/zai-org/ZCode/tree/" +
    revision +
    "\nSMBot adds local session IPC, explicit guide delivery and transcript rendering.\n",
)
for (const file of [
  "app.tsx",
  "session-facade.ts",
  "tui-prompt-handler.ts",
  "prompt-command.ts",
  "app-submit-controller.ts",
  "app-events.ts",
]) {
  if (!applied.has(file)) throw Error("Missing collaboration hook in " + file)
}
const cwd = mkdtempSync(join(tmpdir(), "smbot-cli-"))
function collect(dir) {
  for (const item of readdirSync(join(cwd, dir), { withFileTypes: true })) {
    if (item.name.startsWith(".") || /(\.map|\.d\.ts)$/.test(item.name)) continue
    const path = dir + "/" + item.name
    if (item.isDirectory()) collect(path)
    else if (item.isFile()) files[path] = readFileSync(join(cwd, path))
  }
}
try {
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(folder, name), join(cwd, name))
  for (const cpu of ["arm64", "x64"]) {
    execFileSync(
      "npm",
      ["ci", "--no-audit", "--no-fund", "--ignore-scripts", "--prefer-offline", "--os=darwin", "--cpu=" + cpu],
      { cwd, stdio: "inherit" },
    )
    collect("node_modules")
    if (!Object.keys(files).some((n) => n.includes("opentui-core-darwin-" + cpu + "/") && n.endsWith(".dylib")))
      throw Error("Missing OpenTUI " + cpu)
  }
  const archive = gzipSync(serialize(files))
  writeFileSync(join(folder, "runtime.gz"), archive)
  console.log("ZCode runtime", archive.byteLength, "bytes")
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
