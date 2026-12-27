import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, vi } from "vitest"

// Even fake child processes go through the real settings importer.
beforeEach(() => {
  const dir = join(tmpdir(), "synthetic-agents-" + randomUUID())
  for (const key of ["CODEX_HOME", "DSH_HOME", "ZCODE_HOME"]) vi.stubEnv(key, join(dir, key))
  for (const key of ["CODEX_CONFIG", "SMBOT_CODEX_DESKTOP", "SMBOT_DEEPSEEK_DESKTOP", "SMBOT_ZCODE_DESKTOP"])
    vi.stubEnv(key, undefined)
})
afterEach(() => vi.unstubAllEnvs())
