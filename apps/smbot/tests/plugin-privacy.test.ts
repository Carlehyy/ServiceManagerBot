import { it, expect } from "vitest"
import { mkdtempSync, rmSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readAdminAudit, recordAdminAudit, adminAuditPath } from "../src/admin/audit.js"

it("redacts legacy per-member actions before limiting shared audit results", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "audit-"))
  try {
    recordAdminAudit({ baseDir, operator: "admin", category: "名单与策略", action: "allowed" })
    for (const action of ["plugin-config", "http-create_issue"])
      appendFileSync(
        adminAuditPath(baseDir),
        JSON.stringify({
          ts: "now",
          operator: "marker",
          category: "外部集成",
          action,
          target: "private",
          scope: "private",
          allowed: true,
        }) + "\n",
      )
    appendFileSync(adminAuditPath(baseDir), '{"ts":"now","scope":"private"}\n')
    expect(readAdminAudit(baseDir, 1).map((r) => r.action)).toEqual(["allowed"])
    expect(JSON.stringify(readAdminAudit(baseDir))).not.toContain("private")
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})
