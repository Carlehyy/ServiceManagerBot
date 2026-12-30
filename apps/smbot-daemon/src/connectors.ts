import { homedir } from "node:os"
import { join } from "node:path"
import { zcodeSource } from "./background.js"
import { harnessDelta, zcodeDelta } from "./native-recovery.js"
import { changed, type SessionHead, type DesktopDelta } from "./session-control.js"
import type { DatabaseSync } from "node:sqlite"
import type { AcpPresetId } from "../../smbot/src/agent/acp/presets.js"
import { AcpError, type AcpConnection } from "../../smbot/src/agent/acp/stdio.js"
import type { TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"
import { loadCodexSession } from "./codex-session.js"
import { desktopAlias, openZcodeSession, type NativeHarnessMode } from "./session-guards.js"

interface Context {
  db: DatabaseSync
  connection: AcpConnection
  signal: AbortSignal
  frame: TurnStart
  root?: string
  native?: string
  bind: (id: string) => void
}

// A connector can open only the locally resolved binding. The runner owns
// admission, authorization, cancellation, durable receipts and the one prompt.
interface Connector {
  desktop: "writer" | "observer" | "none"
  hostBackground?: true
  prepareMode?: () => NativeHarnessMode
  open(context: Context): Promise<string>
  readObserver?: (db: DatabaseSync, scope: string, native: string, cwd: string, head: SessionHead) => DesktopDelta | undefined
  validate?: (text: string) => void
}

function nativeSession({ connection, signal, native, bind }: Context) {
  return native ? connection.loadSession(native, signal) : connection.newSession(signal, false, bind)
}

export const connectors: Record<AcpPresetId, Connector> = {
  codeagent: { desktop: "none", open: nativeSession },
  deepseek: {
    hostBackground: true, desktop: "observer", open: nativeSession, prepareMode: () => ({}),
    readObserver: (_db, _scope, native, cwd, head) =>
      harnessDelta(process.env.DSH_HOME || join(homedir(), ".dsh"), native, cwd, head),
  },
  codex: {
    hostBackground: true,
    desktop: "writer",
    open: ctx => ctx.native ? loadCodexSession(ctx.connection, ctx.native, ctx.signal) : nativeSession(ctx),
  },
  zcode: {
    hostBackground: true,
    desktop: "observer",
    open: ({ db, connection, signal, frame, native, bind, root }) =>
      openZcodeSession(db, connection, signal, frame.scope, frame.cwd, native, bind, frame.thought, root),
    readObserver(db, scope, native, cwd, head) {
      const backend = desktopAlias(native, cwd)
      if (db.prepare("SELECT backend FROM zcode_backends WHERE scope=?").get(scope)?.backend !== backend)
        throw changed()
      return zcodeDelta(zcodeSource(process.env), backend, cwd, head)
    },
    validate(text) {
      if (/\[(?:Turn failed:|回合失败：)/.test(text) &&
          /(?:This reply was not completed — resolve the cause above, then resend\.|本次回复未完成——请先处理上述问题，再重新发送。)\]$/.test(text.trimEnd()))
        throw new AcpError(/1310|使用上限/.test(text) ? "quota" : "zcode")
    },
  },
}
