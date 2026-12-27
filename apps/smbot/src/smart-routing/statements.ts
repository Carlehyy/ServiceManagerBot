import type { DatabaseSync, StatementSync } from "node:sqlite"

// Scoped to one connection. Only synchronous get/all/run calls with fully bound parameters.
// Keep native statement allocation bounded on the per-message dispatch path.
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>()

export function statement(db: DatabaseSync, sql: string) {
  let cache = statements.get(db)
  if (!cache) {
    cache = new Map()
    statements.set(db, cache)
  }
  const existing = cache.get(sql)
  if (existing) return existing
  const prepared = db.prepare(sql)
  if (cache.size < 64) cache.set(sql, prepared)
  return prepared
}
