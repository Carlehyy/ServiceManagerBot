import { type FormNote } from "../agent/acp/codex-input.js"
import { employeeReply } from "./employee-reply.js"
import type { DesktopPair, SessionCheck, SessionState } from "../agent/acp/turn-protocol.js"
import { deliverySchema, indexOutputs } from "./employee-deliveries.js"
import { deliveryRefs, type Output } from "../agent/acp/deliveries.js"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, renameSync } from "node:fs"
import path from "node:path"
import { employeeSteps, type EmployeeStep } from "../agent/acp/employee-steps.js"
import type { EmployeeActivityRange } from "./employee-activity-range.js"

export type EmployeeConversationStatus = "idle" | "running" | "waiting_input" | "interrupted"
export interface EmployeeConversation {
  parentId?: string
  forkId?: string
  cwd?: string
  settingsAt?: number
  thought?: string
  usage?: { used: number; size: number }
  manualUnread?: string
  replyAt?: number
  replyPreview?: string
  pinned?: boolean
  lastFailed?: boolean
  archived?: boolean
  model?: string
  id: string
  ownerId: number
  agentId: string
  title: string
  status: EmployeeConversationStatus
  createdAt: number
  updatedAt: number
  /** 最近一条非空消息折成的单行纯文本，100 字以内。只有 list() 返回；会话里还没有可显示的文字时不带。 */
  preview?: string
  /** 最近一条已结束（完成、失败或中断）的助手回复的 id，仍在生成的不算。只有 list() 返回；还没有已结束的回复时不带。 */
  lastReplyId?: string
  readReplyId?: string
  queueStamp?: string
}
export interface EmployeeMessage {
  desktop?: true
  id: string
  conversationId: string
  clientMessageId?: string
  role: "user" | "assistant" | "system"
  content: string
  quoteId?: string
  steps?: EmployeeStep[]
  elapsedMs?: number
  status: "complete" | "running" | "failed" | "interrupted"
  createdAt: number
}

export interface EmployeeEvent {
  id: number
  type: "message" | "ask" | "status" | "error"
  payload: unknown
  createdAt: number
}
export interface EmployeeAsk {
  id: string
  conversationId: string
  messageId: string
  /**
   * agent 的 JSON-RPC id，原样保存。库里的记录损坏、解不出数字或字符串时为 null：
   * 这条 ASK 仍可展示，但调用方不得据此回写答复。
   */
  requestId: number | string | null
  payload: unknown
  status: "pending" | "answered" | "cancelled" | "sending" | "submitted" | "failed" | "unconfirmed" | "declined" | "dismissed" | "expired" | "unavailable"
  /** 用户提交的回答，与问题列表逐题对应；未回答或已取消时为空数组。 */
  answers: string[][]
  createdAt: number
}

/** 发送消息的开跑结果：重放返回已有消息；会话仍在运行或等待输入时不写入。 */
export type StartTurnResult =
  | { kind: "replayed"; userMessage: EmployeeMessage }
  | { kind: "busy" }
  | { kind: "started"; userMessage: EmployeeMessage; replyMessage: EmployeeMessage }

export interface PendingTurn {
  id: string
  conversationId: string
  ownerId: number
  scope: string
  nodeId: string
  deadline: number
  username: string
  answer?: string
  generation?: number
  stopAt?: number
  handoff?: number
  lastSeq?: number
  // Empty digest means startTurn committed but dispatch has not been attempted.
  dispatchHash?: string
  wasBound?: number
  policy?: string
}

export type Handoff = {
  conversationId:string; ownerId:number; id:string; nodeId:string; generation:number
  scope:string; clientId:string; username:string; policy:string; expires:number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS employee_roster (
  owner_id INTEGER NOT NULL, agent_id TEXT NOT NULL, pinned INTEGER DEFAULT 0,
  shape TEXT, tone TEXT, revision TEXT, image TEXT, PRIMARY KEY(owner_id, agent_id)
);
CREATE TABLE IF NOT EXISTS employee_quick_inputs (
  owner_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision > 0), items TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS digital_employee_conversations (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle', created_at REAL NOT NULL, updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_de_conversation_owner_updated ON digital_employee_conversations(owner_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS digital_employee_turns (
  conversation_id TEXT PRIMARY KEY REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE, node_id TEXT NOT NULL, scope TEXT NOT NULL, deadline INTEGER NOT NULL,
  username TEXT NOT NULL, answer TEXT
);
CREATE TABLE IF NOT EXISTS digital_employee_controls (
  message_id TEXT PRIMARY KEY REFERENCES digital_employee_turns(message_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, stop_at INTEGER, handoff INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS digital_employee_holds (
  conversation_id TEXT PRIMARY KEY REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  scope TEXT NOT NULL, message_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS digital_employee_bindings (
  conversation_id TEXT PRIMARY KEY REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  scope TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_de_binding_scope ON digital_employee_bindings(scope);
CREATE TABLE IF NOT EXISTS digital_employee_queue (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL, content TEXT NOT NULL, priority INTEGER NOT NULL,
  UNIQUE(conversation_id, client_id)
);
CREATE TABLE IF NOT EXISTS digital_employee_dispatch (
  message_id TEXT PRIMARY KEY REFERENCES digital_employee_turns(message_id) ON DELETE CASCADE,
  request_hash TEXT NOT NULL DEFAULT '', was_bound INTEGER NOT NULL, policy TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS digital_employee_sync (
  conversation_id TEXT PRIMARY KEY REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  scope TEXT NOT NULL, revision TEXT NOT NULL, enabled INTEGER NOT NULL, ack TEXT
);
CREATE TABLE IF NOT EXISTS digital_employee_handoffs (
  conversation_id TEXT PRIMARY KEY REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL, queue_seq INTEGER UNIQUE NOT NULL REFERENCES digital_employee_queue(seq) ON DELETE CASCADE,
  node_id TEXT NOT NULL, generation INTEGER NOT NULL, scope TEXT NOT NULL, username TEXT NOT NULL,
  policy TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS digital_employee_messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  client_message_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL, created_at REAL NOT NULL,
  UNIQUE(conversation_id, client_message_id)
);
CREATE INDEX IF NOT EXISTS idx_de_message_conversation_created ON digital_employee_messages(conversation_id, created_at, id);
-- 反向扫描按时间降序、同秒按 id 升序。仅索引角色，回复完成时无需维护状态索引。
CREATE INDEX IF NOT EXISTS idx_de_assistant_time ON digital_employee_messages(created_at, id DESC) WHERE role='assistant';
CREATE TABLE IF NOT EXISTS digital_employee_asks (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL, request_id_json TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at REAL NOT NULL,
  answers_json TEXT NOT NULL DEFAULT '[]',
  UNIQUE(message_id, request_id_json)
);
CREATE TABLE IF NOT EXISTS digital_employee_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_de_event_conversation_id ON digital_employee_events(conversation_id, id);
`

/** 会话列表里每条会话带回的最近文本的长度上限（字符数）。截断在 SQLite 里完成，消息正文不整段读出。 */
const PREVIEW_CHARS = 100
/**
 * 「消息非空」与预览所认的空白字符（码点），与 JavaScript 的 \s 是同一份：SQLite 的 trim 只按给出的字符集合裁剪，
 * 用同一份表才能保证「跳过空白消息」（SQL）与「折成单行后是否为空」（JS）的判断一致。
 */
const BLANK_CODE_POINTS = [9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279]
const SQL_BLANK = `char(${BLANK_CODE_POINTS.join(",")})`

/**
 * 会话列表：每条会话连同最近文本与最近一条已结束的助手回复，由一条语句取齐，不逐个会话再查库。
 * 两个关联子查询都从会话最新的一条消息沿 idx_de_message_conversation_created 往回找，遇到第一条符合条件的消息即停，
 * 不读取整个会话的消息。最新与否按「写入时间、同刻按写入先后（rowid）」判定，与 messages() 的顺序一致：
 * 索引只保证按时间有序，所以同一时刻写入的那几条要在内存里再分先后。
 */
const LIST_CONVERSATIONS = `
SELECT c.parent_id, c.fork_id, c.read_reply_id, c.cwd, c.settings_at, c.thought, c.context_used, c.context_size, c.manual_unread,
  (SELECT m.created_at + COALESCE(m.elapsed_ms,0)/1000.0 FROM digital_employee_messages m
    WHERE m.conversation_id=c.id AND m.role='assistant' AND m.status='complete'
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS reply_at,
  (SELECT substr(ltrim(m.content, ${SQL_BLANK}),1,${PREVIEW_CHARS}) FROM digital_employee_messages m
    WHERE m.conversation_id=c.id AND m.role='assistant' AND m.status='complete'
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS reply_preview,
  (SELECT group_concat(q.seq) FROM digital_employee_queue q WHERE q.conversation_id=c.id) AS queue_stamp,
  c.pinned, c.archived, c.model, c.id, c.owner_id, c.agent_id, c.title, c.status, c.created_at, c.updated_at,
  (SELECT m.status FROM digital_employee_messages m
    WHERE m.conversation_id=c.id AND m.role='assistant'
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_status,
  (SELECT m.id FROM digital_employee_messages m
    WHERE m.conversation_id=c.id AND m.role='assistant' AND m.status<>'running'
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_reply_id,
  (SELECT substr(ltrim(CASE
      WHEN m.role='user' AND m.content LIKE '> 引用 · %' AND instr(m.content,char(10)||char(10))>0
      THEN substr(m.content,instr(m.content,char(10)||char(10))+2) ELSE m.content END, ${SQL_BLANK}), 1, ${PREVIEW_CHARS})
    FROM digital_employee_messages m
    WHERE m.conversation_id=c.id AND ltrim(m.content, ${SQL_BLANK})<>''
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS preview
FROM digital_employee_conversations c WHERE c.owner_id=? ORDER BY c.updated_at DESC, c.id DESC
`

export const DESKTOP_HANDOFF_MS = 24 * 3600_000

export class DigitalEmployeeStore {
  readonly failedDeliveries = new Set<string>()
  readonly db: DatabaseSync
  private closed = false
  /**
   * 磁盘库的独占锁：相邻锁库 <库文件>.lock 上的写事务（BEGIN IMMEDIATE），从构造保持到 close()。
   * 进程崩溃时操作系统随句柄收回，不需要清理。内存库与没有取得锁的进程为 null。
   */
  private lock: DatabaseSync | null = null
  constructor(file: string | null = null, private readonly now = () => Date.now() / 1000) {
    if (file && file !== ":memory:") {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      this.db = new DatabaseSync(file)
      try { chmodSync(file, 0o600) } catch { /* Windows ACL 由运行账号控制 */ }
    } else this.db = new DatabaseSync(":memory:")
    try {
      this.db.exec("PRAGMA foreign_keys=ON")
      this.db.exec("PRAGMA busy_timeout=5000")
      this.db.exec("PRAGMA journal_mode=WAL")
      this.db.exec("PRAGMA synchronous=FULL")
      const version = Number((this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0)
      if (version > 1) throw new Error("数字员工数据库版本高于当前服务支持版本")
      // 启动收敛（把遗留的运行态改写为中断/取消）只由确认「没有别的进程在使用这个库」的那一个执行。
      // 磁盘库用相邻锁库判定：取得锁说明上一个持有者已经退出（正常关闭或进程崩溃，锁都随句柄释放），
      // 遗留的运行态确实是它留下的；取不到说明另一个服务正在使用同一个库，库里运行中的会话可能正是
      // 它在跑的，保持原样。锁库只借 SQLite 的文件锁，不存数据，也不影响别的连接读写本库。
      let recover = true
      if (file && file !== ":memory:") {
        try {
          this.lock = new DatabaseSync(`${file}.lock`)
          // 最多等 1 秒：重启时旧进程可能正在收尾，等它关掉数据库后由本进程接手收敛。
          this.lock.exec("PRAGMA journal_mode=MEMORY")
          this.lock.exec("PRAGMA busy_timeout=1000")
          this.lock.exec("BEGIN IMMEDIATE")
        } catch (error) {
          this.lock?.close()
          this.lock = null
          // 锁被占用才是「别的进程在用」：本进程不收敛，照常启动。锁库打不开或已损坏属于异常，
          // 带上锁库路径让初始化失败，免得被当成「别的进程在用」而悄悄跳过收敛。
          const code = (error as { errcode?: unknown }).errcode
          if (typeof code === "number" && (code & 0xff) === 5) recover = false
          else throw new Error(`数字员工锁库不可用（${file}.lock）: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        }
      }
      if (file && file !== ":memory:") {
        const columns = this.db.prepare("PRAGMA table_info(digital_employee_messages)").all()
        if (columns.length && !columns.some(c => c.name === "files_indexed")) {
          if (!recover) throw new Error("升级交付文件前请先停止旧服务")
          // Include committed WAL pages. Publish the snapshot only once SQLite finishes.
          const directory = mkdtempSync(file + ".pre-deliveries-")
          const pending = path.join(directory, "backup.tmp")
          this.db.prepare("VACUUM INTO ?").run(pending)
          chmodSync(pending, 0o600)
          renameSync(pending, path.join(directory, "backup.db"))
        }
      }
      this.db.exec("BEGIN IMMEDIATE")
      try {
        this.db.exec(SCHEMA)
        this.db.exec(deliverySchema)
        if (!this.db.prepare("PRAGMA table_info(digital_employee_messages)").all().some(c => c.name === "files_indexed"))
          this.db.exec("ALTER TABLE digital_employee_messages ADD COLUMN files_indexed INTEGER NOT NULL DEFAULT 0")
        if (!this.db.prepare("PRAGMA table_info(employee_roster)").all().some(c => c.name === "group_name"))
          this.db.exec("ALTER TABLE employee_roster ADD COLUMN group_name TEXT")
        if (!this.db.prepare("PRAGMA table_info(digital_employee_messages)").all().some(c => c.name === "steps"))
          this.db.exec("ALTER TABLE digital_employee_messages ADD COLUMN steps TEXT")
        if (!this.db.prepare("PRAGMA table_info(digital_employee_messages)").all().some(c => c.name === "quote_id"))
          this.db.exec("ALTER TABLE digital_employee_messages ADD COLUMN quote_id TEXT")
        const columns = this.db.prepare("PRAGMA table_info(digital_employee_conversations)").all()
        for (const name of ["parent_id", "fork_id"]) {
          if (!columns.some(c => c.name === name)) this.db.exec("ALTER TABLE digital_employee_conversations ADD COLUMN " + name + " TEXT")
        }
        if (!columns.some(c => c.name === "pinned")) this.db.exec("ALTER TABLE digital_employee_conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
        if (!this.db.prepare("PRAGMA table_info(digital_employee_messages)").all().some(c => c.name === "elapsed_ms")) {
          this.db.exec("ALTER TABLE digital_employee_messages ADD COLUMN elapsed_ms INTEGER")
        }
        if (!columns.some(c => c.name === "archived")) this.db.exec("ALTER TABLE digital_employee_conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")
        if (!columns.some(c => c.name === "model")) this.db.exec("ALTER TABLE digital_employee_conversations ADD COLUMN model TEXT")
        if (!columns.some(c => c.name === "read_reply_id")) {
          this.db.exec("ALTER TABLE digital_employee_conversations ADD COLUMN read_reply_id TEXT")
        }
        for (const field of ["cwd TEXT", "cwd_host TEXT", "thought TEXT", "settings_at INTEGER NOT NULL DEFAULT 0", "context_used INTEGER", "context_size INTEGER", "manual_unread TEXT"]) {
          if (!columns.some(c => c.name === field.split(" ")[0])) this.db.exec("ALTER TABLE digital_employee_conversations ADD COLUMN " + field)
        }
        this.db.exec("PRAGMA user_version=1")
        if (recover) {
          this.db.prepare("UPDATE digital_employee_conversations SET status='interrupted' WHERE status IN ('running','waiting_input') AND id NOT IN (SELECT conversation_id FROM digital_employee_turns)").run()
          this.db.prepare("UPDATE digital_employee_messages SET status='interrupted' WHERE status='running' AND id NOT IN (SELECT message_id FROM digital_employee_turns)").run()
          this.db.prepare("UPDATE digital_employee_asks SET status=CASE status WHEN 'sending' THEN 'unconfirmed' ELSE 'cancelled' END WHERE status IN ('pending','sending') AND message_id NOT IN (SELECT message_id FROM digital_employee_turns)").run()
        }
        this.db.exec("COMMIT")
      } catch (error) {
        this.db.exec("ROLLBACK")
        throw error
      }
    } catch (error) {
      // 初始化失败：数据库句柄与已经取得的锁都要放掉，再把最初的错误抛给调用方。
      try { this.close() } catch { /* 收尾失败不覆盖最初的初始化错误 */ }
      throw error
    }
  }

  // Hints contain no conversation data. Publish only after commit, never on rollback.
  private readonly listeners = new Set<(ownerId: number, stream: boolean) => void>()
  private change: { ownerId: number; stream: boolean } | undefined
  subscribe(listener: (ownerId: number, stream: boolean) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private publish(ownerId: number, stream = false) {
    for (const listener of this.listeners) {
      try { listener(ownerId, stream) } catch { /* readers reconcile on reconnect */ }
    }
  }

  private changed(id: string, stream = false) {
    if (!this.listeners.size) return
    const row = this.db.prepare("SELECT owner_id FROM digital_employee_conversations WHERE id=?").get(id)
    if (!row) return
    const ownerId = Number(row.owner_id)
    if (this.inTransaction) this.change = { ownerId, stream: stream && (this.change?.stream ?? true) }
    else this.publish(ownerId, stream)
  }

  private inTransaction = false
  /**
   * 多步写入共用一个写事务：work 里的写入要么全部提交，要么全部回滚，
   * 失败时不会留下「用户消息已落库、助手回复没有」这类半截状态。构造初始化有自己的事务，不经过这里。
   */
  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    this.inTransaction = true
    try {
      const result = work()
      this.db.exec("COMMIT")
      if (this.change) this.publish(this.change.ownerId, this.change.stream)
      return result
    } catch (error) {
      try { this.db.exec("ROLLBACK") } catch { /* 连接已失效时回滚也会失败：仍抛出最初的写入错误 */ }
      throw error
    } finally {
      this.change = undefined
      this.inTransaction = false
    }
  }

  indexPreviousFiles(cid: string, cwd: string) {
    const old = this.db.prepare(`SELECT id,content,files_indexed FROM digital_employee_messages
      WHERE conversation_id=? AND role='assistant' AND status='complete'
      AND (files_indexed=0 OR (files_indexed=1 AND instr(content,'[下载文件](')>0))
      ORDER BY created_at DESC LIMIT 32`).all(cid)
    if (old.length) this.transaction(() => {
      for (const row of old) {
        const text = String(row.content)
        const paths = new Set(row.files_indexed === 0 ? deliveryRefs(text,cwd) : [])
        // Recover image references only. External links remain owner-initiated, with no background read.
        if (text.includes("[下载文件](")) {
          for (const path of deliveryRefs(text,cwd,true)) {
            if (paths.size >= 20) break
            if (/\.(?:png|jpe?g|webp|gif)$/i.test(path)) paths.add(path)
          }
        }
        indexOutputs(this.db,cid,String(row.id),Array.from(paths, path => ({path})))
      }
    })
    return old.length === 32
  }

  freezeDirectory(owner: number, agent: string, cwd: string, host: string) {
    this.db.prepare("UPDATE digital_employee_conversations SET cwd=?,cwd_host=? WHERE owner_id=? AND agent_id=? AND cwd IS NULL")
      .run(cwd, host, owner, agent)
  }

  sameHost(id: string, host: string) {
    return !!this.db.prepare("SELECT 1 FROM digital_employee_conversations WHERE id=? AND (cwd IS NULL OR cwd_host=?)").get(id, host)
  }

  roster(owner: number, agent: string) {
    const row = this.db.prepare("SELECT group_name,pinned,shape,tone,revision,image IS NOT NULL AS photo FROM employee_roster WHERE owner_id=? AND agent_id=?").get(owner,agent)
    return { ...(row?.group_name ? { group: String(row.group_name) } : {}), ...(row?.pinned ? { pinned: true } : {}),
      ...(row?.revision ? { avatar: { shape: row.shape, tone: row.tone, revision: row.revision, image: !!row.photo } } : {}) }
  }

  groupAgent(owner: number, agent: string, group: string) {
    this.db.prepare("INSERT INTO employee_roster(owner_id,agent_id,group_name) VALUES(?,?,?) ON CONFLICT(owner_id,agent_id) DO UPDATE SET group_name=excluded.group_name")
      .run(owner, agent, group || null)
    this.publish(owner)
  }

  pinAgent(owner: number, agent: string, pinned: boolean) {
    this.db.prepare("INSERT INTO employee_roster(owner_id,agent_id,pinned) VALUES(?,?,?) ON CONFLICT(owner_id,agent_id) DO UPDATE SET pinned=excluded.pinned")
      .run(owner,agent,Number(pinned))
    this.publish(owner)
  }

  markUnread(id: string, owner: number, token: string | null) {
    const result = token !== null
      ? this.db.prepare("UPDATE digital_employee_conversations SET manual_unread=NULL WHERE id=? AND owner_id=? AND manual_unread=?").run(id,owner,token)
      : this.db.prepare("UPDATE digital_employee_conversations SET manual_unread=? WHERE id=? AND owner_id=?").run(randomUUID(),id,owner)
    if (result.changes) this.publish(owner)
  }

  usage(id: string, usage?: { used: number; size: number }) {
    this.db.prepare("UPDATE digital_employee_conversations SET context_used=?,context_size=? WHERE id=?")
      .run(usage?.used ?? null,usage?.size ?? null,id)
  }

  create(ownerId: number, agentId: string, title = "新会话", cwd?: string, host?: string, defaults?: { model: string; thought?: string }): EmployeeConversation {
    const id = randomUUID()
    const now = this.now()
    this.db.prepare("INSERT INTO digital_employee_conversations(id,owner_id,agent_id,title,status,created_at,updated_at,cwd,cwd_host,model,thought,settings_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, ownerId, agentId, title.slice(0, 120), "idle", now, now, cwd ?? null, host ?? null,
        defaults?.model ?? null, defaults?.thought ?? null, defaults ? Date.now() : 0)
    this.publish(ownerId)
    return this.get(id, ownerId)!
  }

  /** 这个成员在该助手下还没有任何消息的空闲会话：再次点「新建会话」时回到它，历史列表里不会堆出一串空的「新会话」。 */
  findEmpty(ownerId: number, agentId: string, cwd?: string, host?: string): EmployeeConversation | null {
    const row = this.db.prepare(
      "SELECT parent_id, fork_id, cwd, settings_at, thought, context_used, context_size, manual_unread, pinned, archived, model, id, owner_id, agent_id, title, status, created_at, updated_at FROM digital_employee_conversations c WHERE c.owner_id=? AND c.agent_id=? AND c.cwd IS ? AND c.cwd_host IS ? AND c.status='idle' AND c.archived=0 AND NOT EXISTS (SELECT 1 FROM digital_employee_messages m WHERE m.conversation_id=c.id) ORDER BY c.created_at DESC LIMIT 1",
    ).get(ownerId, agentId, cwd ?? null, host ?? null) as Record<string, unknown> | undefined
    return row ? conversationRow(row) : null
  }

  /**
   * 这个成员的会话列表（按更新时间倒序），每条附带最近文本 preview 与最近一条已结束的助手回复 lastReplyId，
   * 两个字段没有对应的消息时不带。它们由同一条语句里的两个关联子查询取回：各自从会话最新的一条消息往回找，
   * 找到第一条符合条件的消息即停；预览在库里截到 100 字以内，消息正文不整段读出。
   */
  list(ownerId: number): EmployeeConversation[] {
    return (this.db.prepare(LIST_CONVERSATIONS).all(ownerId) as Array<Record<string, unknown>>).map(conversationListRow)
  }

  /** 近 30 个北京时间自然日，按发起时间归组。只取运行元数据，消息正文不出库。 */
  activity(ownerId: number, visibleAgents: string[], range?: EmployeeActivityRange) {
    const now = this.now()
    const midnight = Math.floor((now + 28800) / 86400) * 86400 - 28800
    const today = new Date((midnight + 28800) * 1000).toISOString().slice(0, 10)
    if (range && range.to > today) return null
    const start = range ? Date.parse(range.from) / 1000 - 28800 : midnight - 29 * 86400
    const end = range ? Date.parse(range.to) / 1000 - 28800 + 86400 : midnight + 86400
    const ids = JSON.stringify(visibleAgents)
    // startTurn 同一事务、同一时刻依次写入带 client_message_id 的问题与回复。
    // 分支不复制发送请求 ID。桌面导入只保留来源标记，两者都不计入平台执行。
    const days = this.db.prepare(`
      WITH messages AS (
        SELECT c.agent_id AS agentId, c.id AS cid, m.role, m.status, m.elapsed_ms, m.created_at,
          date(m.created_at, 'unixepoch', '+8 hours') AS date,
          lag(m.client_message_id) OVER (PARTITION BY c.id, round(m.created_at,3) ORDER BY m.rowid) AS request
        FROM digital_employee_conversations c JOIN digital_employee_messages m ON m.conversation_id=c.id
        WHERE c.owner_id=? AND c.agent_id IN (SELECT value FROM json_each(?))
          AND m.created_at >= ? AND m.created_at < ? AND m.created_at <= ?
      ), replies AS (
        SELECT *, first_value(CASE WHEN status='failed' THEN cid END) OVER (
          PARTITION BY agentId, date ORDER BY (status='failed') DESC, created_at DESC, cid
        ) AS failedConversation
        FROM messages WHERE role='assistant' AND request IS NOT NULL AND request NOT LIKE 'desktop:%' AND status IN ('complete','failed','interrupted')
      )
      SELECT agentId, date, sum(status='complete') AS complete, sum(status='failed') AS failed,
        sum(status='interrupted') AS interrupted, failedConversation,
        coalesce(sum(elapsed_ms) FILTER (WHERE status='complete'),0) AS elapsedMs,
        count(elapsed_ms) FILTER (WHERE status='complete') AS timed
      FROM replies GROUP BY agentId, date, failedConversation ORDER BY date, agentId
    `).all(ownerId, ids, start, end, now)
    const waiting = this.db.prepare(`
      SELECT agent_id AS agentId, id AS conversationId FROM digital_employee_conversations
      WHERE owner_id=? AND agent_id IN (SELECT value FROM json_each(?)) AND status='waiting_input'
      ORDER BY updated_at DESC, id
    `).all(ownerId, ids)
    const conversations = this.db.prepare(`
      SELECT agent_id AS agentId, count(*) AS total FROM digital_employee_conversations
      WHERE owner_id=? AND agent_id IN (SELECT value FROM json_each(?))
      GROUP BY agent_id
    `).all(ownerId, ids)
    return { today, days, waiting, conversations, ...(range ? { range } : {}) }
  }

  get(id: string, ownerId: number): EmployeeConversation | null {
    const row = this.db.prepare("SELECT parent_id, fork_id, cwd, settings_at, thought, context_used, context_size, manual_unread, pinned, archived, model, id, owner_id, agent_id, title, status, created_at, updated_at FROM digital_employee_conversations WHERE id=? AND owner_id=?")
      .get(id, ownerId) as Record<string, unknown> | undefined
    return row ? conversationRow(row) : null
  }

  messages(conversationId: string): EmployeeMessage[] {
    return (this.db.prepare("SELECT id, conversation_id, client_message_id, role, content, status, quote_id, steps, elapsed_ms, created_at FROM digital_employee_messages WHERE conversation_id=? ORDER BY created_at, rowid")
      .all(conversationId) as Array<Record<string, unknown>>).map(messageRow)
  }

  // Indexed change hint only. Always re-check visibility when reading the actual messages.
  portraitActivity(owner: number) {
    return this.db.prepare(`SELECT id, updated_at, status FROM digital_employee_conversations
      WHERE owner_id=? ORDER BY updated_at DESC LIMIT 1`).get(owner)
  }

  // Only original member turns. Copies in a branch have no client message ID.
  portraitMessages(owner: number, agents: string[]) {
    if (!agents.length) return []
    const rows = this.db.prepare(`SELECT m.id, m.conversation_id, m.created_at, substr(m.content,1,1501) AS content
      FROM digital_employee_conversations c JOIN digital_employee_messages m ON m.conversation_id=c.id
      WHERE c.owner_id=? AND c.agent_id IN (SELECT value FROM json_each(?))
        AND m.role='user' AND m.status='complete' AND m.client_message_id IS NOT NULL AND m.client_message_id NOT LIKE 'desktop:%'
      ORDER BY m.created_at DESC,m.rowid DESC LIMIT 120`).all(owner, JSON.stringify(agents))
    return rows.map(row => ({ id: String(row.id), room: String(row.conversation_id), text: String(row.content), at: Math.round(Number(row.created_at) * 1000) }))
  }

  search(owner: number, agents: string[], query: string, conversation: string | undefined, offset: number) {
    // Apply visibility and ownership before pagination. Only a short excerpt crosses the API.
    const rows = this.db.prepare(`SELECT m.id, m.conversation_id, m.role, m.created_at, c.agent_id, c.title, c.archived,
        substr(m.content, max(1, instr(lower(m.content),lower(?)) - 30), 180) AS snippet
      FROM digital_employee_conversations c JOIN digital_employee_messages m ON m.conversation_id=c.id
      WHERE c.owner_id=? AND c.agent_id IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR c.id=?) AND m.role IN ('user','assistant') AND m.status!='running'
        AND instr(lower(m.content), lower(?)) > 0
      ORDER BY m.created_at DESC,m.rowid DESC LIMIT 31 OFFSET ?`)
      .all(query, owner, JSON.stringify(agents), conversation ?? null, conversation ?? null, query, offset)
    return {
      more: rows.length > 30,
      hits: rows.slice(0, 30).map(row => ({
        id: row.id, conversationId: row.conversation_id, agentId: row.agent_id, title: row.title,
        archived: !!row.archived, role: row.role, createdAt: row.created_at, snippet: row.snippet,
      })),
    }
  }

  around(conversationId: string, messageId: string) {
    const anchor = this.messageById(messageId)
    if (!anchor || anchor.conversationId !== conversationId) return null
    const before = this.messagePage(conversationId, 49, messageId)!
    const after = this.messagePage(conversationId, 50, undefined, messageId)!
    return { messages: [...before.messages, anchor, ...after.messages], hasOlder: before.hasOlder, hasNewer: after.hasNewer }
  }

  // The branch owns its new IDs. Do not copy execution leases, remote bindings, pending asks or queued commands.
  branch(source: EmployeeConversation, messageId: string) {
    return this.transaction(() => {
      const anchor = this.db.prepare("SELECT created_at,rowid FROM digital_employee_messages WHERE id=? AND conversation_id=? AND status='complete' AND role IN ('user','assistant')")
        .get(messageId, source.id)
      if (!anchor) return null
      const id = randomUUID()
      const now = this.now()
      const title = Array.from("分支 · " + source.title.replace(/^(?:分支 · )+/, "")).slice(0, 120).join("")
      this.db.prepare(`INSERT INTO digital_employee_conversations
        (id,owner_id,agent_id,title,status,created_at,updated_at,cwd,cwd_host,model,thought,parent_id,fork_id)
        SELECT ?,owner_id,agent_id,?,'idle',?,?,cwd,cwd_host,model,thought,id,? FROM digital_employee_conversations WHERE id=? AND owner_id=?`)
        .run(id, title, now, now, messageId, source.id, source.ownerId)
      const rows = this.db.prepare(`SELECT id,role,quote_id FROM digital_employee_messages WHERE conversation_id=?
        AND (created_at,rowid) <= (?,?) ORDER BY created_at,rowid`).all(source.id, anchor.created_at!, anchor.rowid!)
      const copy = this.db.prepare(`INSERT INTO digital_employee_messages(id,conversation_id,role,content,status,steps,elapsed_ms,created_at,quote_id,client_message_id)
        SELECT ?,?,role,content,status,steps,elapsed_ms,created_at,?,
          CASE WHEN client_message_id LIKE 'desktop:%' THEN client_message_id END FROM digital_employee_messages WHERE id=? AND conversation_id=?`)
      const copyAnswers = this.db.prepare(`INSERT INTO digital_employee_asks
        (id,conversation_id,message_id,request_id_json,payload_json,status,answers_json,created_at)
        SELECT lower(hex(randomblob(16))),?,?,request_id_json,payload_json,status,answers_json,created_at
        FROM digital_employee_asks WHERE conversation_id=? AND message_id=? AND status IN ('answered','submitted')`)
      const copied = new Map<string, string>()
      let read: string | null = null
      for (const row of rows) {
        const next = randomUUID()
        copy.run(next, id, copied.get(String(row.quote_id)) ?? null, row.id!, source.id)
        copied.set(String(row.id), next)
        if (row.role === "assistant") {
          read = next
          copyAnswers.run(id, next, source.id, row.id!)
        }
      }
      this.db.prepare("UPDATE digital_employee_conversations SET read_reply_id=? WHERE id=?").run(read, id)
      this.changed(id)
      return this.get(id, source.ownerId)
    })
  }

  /** 按稳定的写入顺序翻页。多读一条判断是否还有内容，不扫描整段历史。 */
  messagePage(conversationId: string, limit: number, before?: string, after?: string) {
    const cursor = before ?? after
    const anchor = cursor && this.db.prepare("SELECT created_at, rowid FROM digital_employee_messages WHERE conversation_id=? AND id=?")
      .get(conversationId, cursor)
    if (cursor && !anchor) return null
    const order = after ? "ASC" : "DESC"
    const condition = anchor ? "AND (created_at, rowid) " + (after ? ">" : "<") + " (?, ?)" : ""
    const rows = this.db.prepare(`SELECT id,conversation_id,client_message_id,role,content,status,quote_id,steps,elapsed_ms,created_at
      FROM digital_employee_messages WHERE conversation_id=? ${condition}
      ORDER BY created_at ${order}, rowid ${order} LIMIT ?`)
      .all(conversationId, ...(anchor ? [Number(anchor.created_at), Number(anchor.rowid)] : []), limit + 1)
    const messages = rows.slice(0, limit).map(messageRow)
    if (!after) messages.reverse()
    return { messages, hasOlder: !!after || rows.length > limit, hasNewer: !!before || (!!after && rows.length > limit) }
  }

  /**
   * 某条消息之前的最近几条消息，由新到旧，供冷会话接续上下文。位置按「写入时间、同刻按写入先后」判定，
   * 与 messages() 的顺序一致；锚点消息不存在（会话或消息已被删除）时返回空数组。
   */
  recentMessages(conversationId: string, beforeMessageId: string, limit: number): EmployeeMessage[] {
    return (this.db.prepare(`SELECT id, conversation_id, client_message_id, role, content, status, quote_id, steps, elapsed_ms, created_at FROM digital_employee_messages
      WHERE conversation_id=? AND (created_at, rowid) < (SELECT created_at, rowid FROM digital_employee_messages WHERE id=?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(conversationId, beforeMessageId, Math.max(1, Math.min(200, Math.floor(limit)))) as Array<Record<string, unknown>>).map(messageRow)
  }

  /** 二级菜单确认后一次写入模型、深度和用量，订阅者不会看到中间状态。 */
  modelPreference(id: string, ownerId: number, model: string, thought: string, at = Date.now()) {
    const result = this.db.prepare(`UPDATE digital_employee_conversations SET model=?,thought=?,settings_at=?,context_used=NULL,context_size=NULL
      WHERE id=? AND owner_id=? AND settings_at<?`).run(model || null, thought || null, at, id, ownerId, at)
    if (result.changes) this.publish(ownerId)
    return this.get(id, ownerId)
  }

  preference(id: string, ownerId: number, field: "thought" | "model" | "archived" | "pinned", value: string | boolean) {
    const sql = field === "thought" ? "thought=?,context_used=NULL,context_size=NULL" : field === "model" ? "model=?,thought=NULL,context_used=NULL,context_size=NULL" : field === "pinned" ? "pinned=?" : "archived=?"
    this.db.prepare("UPDATE digital_employee_conversations SET " + sql + " WHERE id=? AND owner_id=?")
      .run(typeof value === "boolean" ? Number(value) : value, id, ownerId)
    this.publish(ownerId)
    return this.get(id, ownerId)
  }

  /** 重命名会话只改标题，不动更新时间与排序。 */
  rename(id: string, ownerId: number, title: string): EmployeeConversation | null {
    const result = this.db.prepare("UPDATE digital_employee_conversations SET title=? WHERE id=? AND owner_id=?").run(title, id, ownerId)
    if (result.changes) this.publish(ownerId)
    return Number(result.changes) > 0 ? this.get(id, ownerId) : null
  }

  /**
   * 删除会话及其全部消息、提问与事件，同一事务。先按归属删会话本身：不是该成员的会话一行都不动，
   * 子表更不会被牵连。子表虽有级联删除，这里仍逐表显式清理，不依赖连接上的外键开关。返回是否删掉了记录。
   */
  delete(id: string, ownerId: number): boolean {
    const deleted = this.transaction(() => {
      if (Number(this.db.prepare("DELETE FROM digital_employee_conversations WHERE id=? AND owner_id=?").run(id, ownerId).changes) === 0) return false
      this.db.prepare("UPDATE digital_employee_conversations SET parent_id=NULL,fork_id=NULL WHERE parent_id=? AND owner_id=?").run(id, ownerId)
      for (const table of ["employee_deliveries", "digital_employee_queue", "digital_employee_events", "digital_employee_asks", "digital_employee_messages"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE conversation_id=?`).run(id)
      }
      return true
    })
    if (deleted) this.publish(ownerId)
    return deleted
  }

  // Same order as messages(): a delayed receipt from another computer cannot move backwards.
  markRead(id: string, ownerId: number, replyId: string): string | null {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT c.read_reply_id,
        (old.id IS NULL OR (m.created_at, m.rowid) > (old.created_at, old.rowid)) AS advance
        FROM digital_employee_conversations c
        JOIN digital_employee_messages m ON m.conversation_id=c.id AND m.id=? AND m.role='assistant' AND m.status<>'running'
        LEFT JOIN digital_employee_messages old ON old.id=c.read_reply_id AND old.conversation_id=c.id
        WHERE c.id=? AND c.owner_id=?`).get(replyId, id, ownerId)
      if (!row) return null
      if (!row.advance) return String(row.read_reply_id)
      this.db.prepare("UPDATE digital_employee_conversations SET read_reply_id=? WHERE id=? AND owner_id=?").run(replyId, id, ownerId)
      this.changed(id)
      return replyId
    })
  }

  events(conversationId: string, after: number, limit = 200): EmployeeEvent[] {
    const events = (this.db.prepare("SELECT id,type,payload_json,created_at FROM digital_employee_events WHERE conversation_id=? AND id>? ORDER BY id LIMIT ?")
      .all(conversationId, Math.max(0, after), Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>).map(eventRow)
    // 增量事件只保存消息引用，避免长回复累计保存每一份完整前缀。
    // 同一会话同时只运行一轮。仅展开本页最后一次进度，保留其余事件的游标。
    const progress = [...events].reverse().find(event => event.type === "message" && typeof (event.payload as { partialId?: unknown } | null)?.partialId === "string")
    if (progress) {
      const message = this.messageById((progress.payload as { partialId: string }).partialId)
      if (message?.conversationId === conversationId && message.status === "running") progress.payload = message
    }
    return events
  }

  /** 会话当前最大事件 id，没有事件时为 0：用作「从现在开始」的轮询游标。 */
  latestEventId(conversationId: string): number {
    const row = this.db.prepare("SELECT MAX(id) AS id FROM digital_employee_events WHERE conversation_id=?").get(conversationId) as { id: number | null } | undefined
    return row?.id ?? 0
  }

  queue(id: string): { clientMessageId: string; text: string }[] {
    return this.db.prepare(`SELECT client_id AS clientMessageId, content AS text FROM digital_employee_queue
      WHERE conversation_id=? ORDER BY priority DESC, CASE WHEN priority>0 THEN -seq ELSE seq END`)
      .all(id) as { clientMessageId: string; text: string }[]
  }

  collaboration(id: string) {
    const row = this.db.prepare("SELECT scope,revision,enabled,ack FROM digital_employee_sync WHERE conversation_id=?").get(id)
    if (row) return { scope: String(row.scope), revision: String(row.revision), enabled: row.enabled === 1,
      ...(row.ack ? { ack: String(row.ack) } : {}) }
  }

  configureSync(id: string, scope: string, enabled: boolean, expected: string | null) {
    return this.transaction(() => {
      const old = this.collaboration(id)
      if ((old?.revision ?? null) !== expected || this.binding(id) !== scope || old && old.scope !== scope) return
      const revision = randomUUID()
      this.db.prepare("INSERT OR REPLACE INTO digital_employee_sync VALUES(?,?,?,?,?)")
        .run(id, scope, revision, +enabled, old?.ack ?? null)
      this.db.prepare("DELETE FROM digital_employee_handoffs WHERE conversation_id=? AND message_id LIKE 'desktop:%'").run(id)
      return revision
    })
  }

  // The web request and reply share a millisecond. Reserve the last fraction
  // for the reply so all history, export and branch readers see native order.
  importCodexInputs(
    id: string,
    scope: string,
    cursor: NonNullable<SessionCheck["mirror"]>,
    settled: NonNullable<SessionState["settled"]>,
  ) {
    return this.transaction(() => {
      const old = this.collaboration(id)
      if (
        !old?.enabled ||
        old.scope !== scope ||
        this.binding(id) !== scope ||
        old.revision !== cursor.revision ||
        old.ack !== cursor.ack ||
        this.held(id)
      )
        return false
      const reply = this.messageById(settled.replyId)
      if (
        !reply ||
        reply.conversationId !== id ||
        reply.role !== "assistant" ||
        reply.desktop ||
        reply.status === "running"
      )
        return false
      const prefix = "desktop:insert:" + reply.id + ":"
      const existing = this.db
        .prepare(
          "SELECT client_message_id,content FROM digital_employee_messages WHERE conversation_id=? AND client_message_id LIKE ? ORDER BY rowid",
        )
        .all(id, prefix + "%")
      if (existing.length)
        return (
          existing.length === settled.inputs.length &&
          existing.every(
            (m, i) =>
              m.client_message_id === prefix + settled.inputs[i]!.key && m.content === settled.inputs[i]!.text,
          )
        )
      if (!settled.inputs.length) return true
      for (const input of settled.inputs) {
        const message = this.insertMessage(id, "user", input.text, "complete", prefix + input.key, reply.createdAt)
        this.insertEvent(id, "message", { ...message, desktop: true }, this.now())
      }
      this.db.prepare("UPDATE digital_employee_messages SET created_at=created_at+0.0001 WHERE id=?").run(reply.id)
      this.changed(id)
      return true
    })
  }

  // No prompt dispatch, delivery processing or command parsing for imported text.
  importDesktop(id: string, scope: string, cursor: NonNullable<SessionCheck["mirror"]>, pair: DesktopPair) {
    return this.transaction(() => {
      const old = this.collaboration(id)
      const key = "desktop:" + pair.id
      if (!old?.enabled || old.scope !== scope || this.binding(id) !== scope || old.revision !== cursor.revision ||
          old.ack !== cursor.ack || this.findClientMessage(id, key) || this.isConversationActive(id) || this.held(id)) return false
      const at = this.now()
      for (const role of ["user","assistant"] as const) {
        const user = role === "user"
        // The HTTP client ID grammar excludes colons. Preserve this origin
        // across snapshots and branches without exposing the receipt.
        if (!user) for (const input of pair.additions ?? []) {
          const addition=this.insertMessage(id,"user",input.text,"complete",key+":"+input.key,at)
          this.insertEvent(id,"message",{...addition,desktop:true},at)
        }
        const message = this.insertMessage(id, role, user ? pair.question : pair.answer, user ? "complete" : pair.outcome ?? "complete", user ? key : key + ":reply", at)
        this.insertEvent(id, "message", { ...message, desktop: true }, at)
      }
      this.db.prepare("UPDATE digital_employee_sync SET ack=? WHERE conversation_id=?").run(pair.id, id)
      this.touchConversation(id, "idle")
      this.changed(id)
      return true
    })
  }

  enqueue(id: string, key: string, text: string, mode: "tail" | "first" | "now",
    defer?: { revision: string; scope: string; nodeId: string; generation: number; policy: string; username: string }) {
    return this.transaction(() => {
      if (this.findClientMessage(id, key) || this.queue(id).some(item => item.clientMessageId === key)) return "duplicate"
      if (this.queue(id).length >= 20) return "full"
      this.db.prepare("INSERT INTO digital_employee_queue(conversation_id,client_id,content,priority) VALUES(?,?,?,?)")
        .run(id, key, text, mode === "tail" ? 0 : mode === "first" ? 1 : 2)
      if (defer) {
        const { scope, revision, nodeId, generation, username, policy } = defer
        this.db.prepare(`INSERT OR IGNORE INTO digital_employee_handoffs
          SELECT conversation_id,?,seq,?,?,?,?,?,? FROM digital_employee_queue
          WHERE conversation_id=? AND client_id=? AND EXISTS (SELECT 1 FROM digital_employee_sync
            WHERE conversation_id=? AND scope=? AND enabled=1 AND revision=?)
          AND NOT EXISTS (SELECT 1 FROM digital_employee_queue WHERE conversation_id=? AND client_id<>?)`)
          .run("desktop:" + revision, nodeId, generation, scope, username, policy, Date.now()+DESKTOP_HANDOFF_MS,
            id, key, id, scope, revision, id, key)
      }
      // Persist the stop intent in the same transaction as an immediate insert,
      // even if the platform dies before its abort listener runs.
      if (mode === "now") this.db.prepare(`UPDATE digital_employee_controls SET stop_at=?,handoff=1
        WHERE stop_at IS NULL AND message_id=(SELECT message_id FROM digital_employee_turns WHERE conversation_id=?)`)
        .run(Date.now(), id)
      this.changed(id)
      return "added"
    })
  }

  removeQueued(id: string, key: string) {
    const removed = this.db.prepare("DELETE FROM digital_employee_queue WHERE conversation_id=? AND client_id=?").run(id, key).changes === 1
    if (removed) this.changed(id)
    return removed
  }

  completed(id: string) {
    return this.messageById(id)?.status === "complete"
  }

  pendingTurns(): PendingTurn[] {
    return this.db
      .prepare(
        `SELECT t.conversation_id conversationId,t.message_id id,t.scope,t.node_id nodeId,
      t.deadline,t.username,t.answer,c.owner_id ownerId, x.generation, x.stop_at stopAt, x.handoff, x.last_seq lastSeq,
      d.request_hash dispatchHash,d.was_bound wasBound,d.policy
      FROM digital_employee_turns t LEFT JOIN digital_employee_controls x ON x.message_id=t.message_id
      LEFT JOIN digital_employee_dispatch d ON d.message_id=t.message_id
      JOIN digital_employee_conversations c ON c.id=t.conversation_id`,
      )
      .all().map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null))) as unknown as PendingTurn[]
  }

  markDispatch(id: string, digest: string) {
    return this.db.prepare(`UPDATE digital_employee_dispatch SET request_hash=? WHERE message_id=?
      AND (request_hash='' OR request_hash=?) AND EXISTS(SELECT 1 FROM digital_employee_controls
      WHERE message_id=? AND stop_at IS NULL)`).run(digest,id,digest,id).changes === 1
  }

  handoffs(conversationId?:string) {
    return this.db.prepare(`SELECT h.conversation_id conversationId,h.message_id id,c.owner_id ownerId,
      h.node_id nodeId,h.generation,h.scope,h.username,h.policy,h.expires,q.client_id clientId
      FROM digital_employee_handoffs h JOIN digital_employee_conversations c ON c.id=h.conversation_id
      JOIN digital_employee_queue q ON q.seq=h.queue_seq AND q.conversation_id=c.id
      WHERE (? IS NULL OR c.id=?) ORDER BY h.expires`).all(conversationId ?? null,conversationId ?? null) as Handoff[]
  }

  dropHandoff(id: string) {
    this.db.prepare("DELETE FROM digital_employee_handoffs WHERE message_id=?").run(id)
  }

  requestTurnStop(id: string, now: number, handoff: boolean, seq: number) {
    this.transaction(() => {
      const row = this.db.prepare("SELECT conversation_id FROM digital_employee_turns WHERE message_id=?").get(id)
      if (!row || !this.db.prepare(`UPDATE digital_employee_controls
        SET stop_at=coalesce(stop_at,?),handoff=?,last_seq=max(last_seq,?) WHERE message_id=?`)
        .run(now, +handoff, seq, id).changes) throw Error("missing turn control")
      this.db.prepare("UPDATE digital_employee_turns SET answer=NULL WHERE message_id=?").run(id)
      this.cancelPendingAsks(String(row.conversation_id))
      this.setConversationStatus(String(row.conversation_id), "running")
    })
  }

  held(conversationId: string) {
    return !!this.db.prepare("SELECT 1 FROM digital_employee_holds WHERE conversation_id=?").get(conversationId)
  }

  extendTurn(id: string, deadline: number) {
    this.db.prepare("UPDATE digital_employee_turns SET deadline=? WHERE message_id=? AND deadline<?")
      .run(deadline, id, deadline)
  }

  boundConversation(scope: string) {
    const row = this.db.prepare(`SELECT c.id,c.owner_id FROM digital_employee_bindings b
      JOIN digital_employee_conversations c ON c.id=b.conversation_id WHERE b.scope=?`).get(scope)
    if (row) return this.get(String(row.id), Number(row.owner_id))
  }

  binding(id: string): string | undefined {
    return this.db.prepare("SELECT scope FROM digital_employee_bindings WHERE conversation_id=?").get(id)?.scope as string | undefined
  }

  bind(id: string, scope: string) {
    this.db.prepare("INSERT OR IGNORE INTO digital_employee_bindings VALUES(?,?)").run(id, scope)
  }


  /**
   * 发送消息的开跑写入：用户消息、两条消息事件、「运行中」的助手回复与会话状态在同一事务里落库。
   * 幂等重放与「会话是否仍在运行」的判断都在事务内：同一 clientMessageId 只开跑一次，
   * 运行中或等待输入的会话不会被写入新的一轮。写入中途失败时整轮回滚，会话保持发送前的样子。
   */
  startTurn(conversationId: string, text: string, clientMessageId: string, pending?: Pick<PendingTurn,"nodeId"|"scope"|"deadline"|"username"|"generation"|"policy">): StartTurnResult {
    const createdAt = this.now()
    return this.transaction<StartTurnResult>(() => {
      const prior = this.findClientMessage(conversationId, clientMessageId)
      if (prior) return { kind: "replayed", userMessage: prior }
      if (this.isConversationActive(conversationId)) return { kind: "busy" }
      // 出队与消息写入共用事务，失败时原队列仍可恢复。
      this.db.prepare("DELETE FROM digital_employee_handoffs WHERE conversation_id=?").run(conversationId)
      this.removeQueued(conversationId, clientMessageId)
      // 只在首条消息到达时替换默认标题，保留显式命名和后续轮次的标题。
      // The draft and queue carry the anchor. Neither the model nor the transcript needs the ID.
      const marker = /^(?:附件（工作目录相对路径）：[^\n]+\n)*> 引用 · [^\n]+ (⟦([a-f0-9-]{36})⟧)\n> /.exec(text)
      const quoteId = marker?.[2] && this.db.prepare("SELECT id FROM digital_employee_messages WHERE id=? AND conversation_id=? AND status='complete'")
        .get(marker[2], conversationId) ? marker[2] : undefined
      if (marker) text = text.replace(" " + marker[1], "")
      const title = suggestTitle(text)
      this.db.prepare(`UPDATE digital_employee_conversations SET title=? WHERE id=? AND title='新会话'
        AND NOT EXISTS (SELECT 1 FROM digital_employee_messages WHERE conversation_id=? AND role='user')`)
        .run(title, conversationId, conversationId)
      const userMessage = this.insertMessage(conversationId, "user", text, "complete", clientMessageId, createdAt)
      if (quoteId) {
        this.db.prepare("UPDATE digital_employee_messages SET quote_id=? WHERE id=?").run(quoteId, userMessage.id)
        userMessage.quoteId = quoteId
      }
      this.insertEvent(conversationId, "message", userMessage, createdAt)
      const replyMessage = this.insertMessage(conversationId, "assistant", "", "running", undefined, createdAt)
      if (pending) this.db.prepare("INSERT INTO digital_employee_turns(conversation_id,message_id,node_id,scope,deadline,username) VALUES(?,?,?,?,?,?)")
        .run(conversationId,replyMessage.id,pending.nodeId,pending.scope,pending.deadline,pending.username)
      if (pending?.generation) this.db.prepare("INSERT INTO digital_employee_controls(message_id,generation) VALUES(?,?)")
        .run(replyMessage.id,pending.generation)
      if (pending?.generation && pending.policy)
        this.db.prepare("INSERT INTO digital_employee_dispatch(message_id,was_bound,policy) VALUES(?,?,?)")
          .run(replyMessage.id,+!!this.binding(conversationId),pending.policy)
      this.insertEvent(conversationId, "message", replyMessage, createdAt)
      this.setConversationStatus(conversationId, "running")
      return { kind: "started", userMessage, replyMessage }
    })
  }

  // Only live, successful replies pass this boundary. Preserve the raw
  // transcript of imports, past runs, failed attempts and interruptions.
  finalReply(conversationId: string, messageId: string, draft: string) {
    if (draft.length > 64_000) return draft
    const page = this.messagePage(conversationId, 2, messageId)
    const request = page?.messages.at(-1)
    if (request?.role !== "user" || request.status !== "complete" || request.quoteId) return draft
    const previous = page?.messages.at(-2)
    return employeeReply(attachmentSummary(request.content), draft,
      previous?.role === "assistant" && previous.status === "complete" ? previous.content : undefined)
  }

  /**
   * 本轮收尾：助手回复的终态、对应的消息事件、会话状态与状态事件在同一事务里落库；
   * 失败或中断时再记一条 error 事件，仍在等待的 ASK 一并取消。写入中途失败时整笔回滚。
   */
  finishRun(conversationId: string, messageId: string, content: string, status: "complete" | "failed" | "interrupted", files?: Array<Partial<Output> & { path: string }>, holdScope?: string, handoff = false): void {
    const conversationStatus = status === "interrupted" ? "interrupted" : "idle"
    const createdAt = this.now()
    this.transaction(() => {
      // Commit the exact successor alongside the terminal message. The
      // queue FK invalidates the intent on removal or replacement.
      if (handoff && !holdScope) this.db.prepare(`INSERT INTO digital_employee_handoffs
        SELECT t.conversation_id,t.message_id,q.seq,t.node_id,x.generation,t.scope,t.username,d.policy,?
        FROM digital_employee_turns t JOIN digital_employee_controls x USING(message_id)
        JOIN digital_employee_dispatch d USING(message_id) JOIN digital_employee_queue q USING(conversation_id)
        WHERE t.conversation_id=? AND t.message_id=? AND (x.stop_at IS NULL OR x.handoff=1)
        ORDER BY q.priority DESC, CASE WHEN q.priority>0 THEN -q.seq ELSE q.seq END LIMIT 1`)
        .run(Date.now()+23*3600000,conversationId,messageId)
      if (holdScope) this.db.prepare(`INSERT OR REPLACE INTO digital_employee_holds
        SELECT conversation_id,scope,message_id FROM digital_employee_turns WHERE conversation_id=? AND message_id=? AND scope=?`)
        .run(conversationId, messageId, holdScope)
      this.db.prepare("DELETE FROM digital_employee_turns WHERE conversation_id=? AND message_id=?").run(conversationId,messageId)
      const message = this.messageById(messageId)
      if (message) {
        // 中断时保留停止前已经生成的内容；还没有任何正文时才写入停止原因。
        if (status === "complete" && files && message.conversationId === conversationId) indexOutputs(this.db, conversationId, messageId, files)
        const finalContent = status === "interrupted" && !holdScope && message.content.trim() ? message.content : content
        const elapsedMs = Math.max(0, Math.round((createdAt - message.createdAt) * 1000))
        this.db.prepare("UPDATE digital_employee_messages SET content=?, status=?, elapsed_ms=? WHERE id=?").run(finalContent, status, elapsedMs, messageId)
        this.insertEvent(conversationId, "message", { ...message, content: finalContent, status, elapsedMs }, createdAt)
      }
      // 失败或中断的原因单独记一条 error 事件，页面用它给出提示；消息正文在中断时保留已生成的内容。
      if (status !== "complete") this.insertEvent(conversationId, "error", { error: content }, createdAt)
      this.setConversationStatus(conversationId, conversationStatus)
      this.insertEvent(conversationId, "status", { status: conversationStatus }, createdAt)
      this.cancelPendingAsks(conversationId)
    })
  }

  appendSteps(conversationId: string, messageId: string, steps: EmployeeStep[]) {
    this.transaction(() => {
      const data = JSON.stringify(steps)
      const result = this.db.prepare("UPDATE digital_employee_messages SET steps=? WHERE id=? AND conversation_id=? AND status='running' AND steps IS NOT ?")
        .run(data, messageId, conversationId, data)
      if (result.changes) {
        this.insertEvent(conversationId, "message", { partialId: messageId }, this.now())
        this.changed(conversationId, true)
      }
    })
  }

  /**
   * 回复生成过程中的一次进度保存：只更新仍在运行中的那条助手消息的正文，并写入对应的消息事件，
   * 页面据此边生成边显示。消息已结束（完成、失败、中断）时不做任何事，避免覆盖终态。
   */
  appendPartial(conversationId: string, messageId: string, content: string): void {
    const createdAt = this.now()
    this.transaction(() => {
      const message = this.messageById(messageId)
      if (!message || message.conversationId !== conversationId || message.status !== "running") return
      this.db.prepare("UPDATE digital_employee_messages SET content=? WHERE id=? AND status='running'").run(content, messageId)
      this.insertEvent(conversationId, "message", { partialId: messageId }, createdAt)
      this.changed(conversationId, true)
    })
  }

  appendEvent(conversationId: string, type: EmployeeEvent["type"], payload: unknown): EmployeeEvent {
    const createdAt = this.now()
    const id = this.insertEvent(conversationId, type, payload, createdAt)
    return { id, type, payload, createdAt }
  }

  addMessage(conversationId: string, role: EmployeeMessage["role"], content: string, status: EmployeeMessage["status"], clientMessageId?: string): EmployeeMessage {
    const message = this.insertMessage(conversationId, role, content, status, clientMessageId, this.now())
    this.touchConversation(conversationId, status === "running" ? "running" : undefined)
    return message
  }

  findClientMessage(conversationId: string, clientMessageId: string): EmployeeMessage | null {
    const row = this.db.prepare("SELECT id, conversation_id, role, content, status, quote_id, steps, elapsed_ms, created_at FROM digital_employee_messages WHERE conversation_id=? AND client_message_id=?")
      .get(conversationId, clientMessageId) as Record<string, unknown> | undefined
    return row ? messageRow(row) : null
  }

  updateMessage(id: string, content: string, status: EmployeeMessage["status"]): void {
    this.db.prepare("UPDATE digital_employee_messages SET content=?, status=? WHERE id=?").run(content, status, id)
  }

  setConversationStatus(id: string, status: EmployeeConversationStatus): void {
    this.db.prepare("UPDATE digital_employee_conversations SET status=?, updated_at=? WHERE id=?").run(status, this.now(), id)
    this.changed(id)
  }

  touchConversation(id: string, status?: EmployeeConversationStatus): void {
    this.db.prepare("UPDATE digital_employee_conversations SET updated_at=?, status=COALESCE(?,status) WHERE id=?").run(this.now(), status ?? null, id)
  }

  addAsk(conversationId: string, messageId: string, requestId: number | string, payload: unknown): EmployeeAsk {
    const ask = this.insertAsk(conversationId, messageId, requestId, payload, this.now())
    this.setConversationStatus(conversationId, "waiting_input")
    return ask
  }

  /**
   * 登记一次 ASK：问题记录、ask 事件、「等待输入」的会话状态与状态事件在同一事务里落库。
   * 写入中途失败时整笔回滚，不会出现「会话已显示等待输入、问题却查不到」的状态。
   */
  recordAsk(conversationId: string, messageId: string, requestId: number | string, payload: unknown): EmployeeAsk {
    const createdAt = this.now()
    return this.transaction(() => {
      const ask = this.insertAsk(conversationId, messageId, requestId, payload, createdAt)
      this.insertEvent(conversationId, "ask", ask, createdAt)
      this.setConversationStatus(conversationId, "waiting_input")
      this.insertEvent(conversationId, "status", { status: "waiting_input" }, createdAt)
      return ask
    })
  }

  /** 回答落库：回答与「已回答」状态、会话回到运行中、状态事件和带回答的 ask 事件在同一事务里写入。 */
  answerAsk(conversationId: string, askId: string, answers: string[][], command?: string, status: EmployeeAsk["status"] = "answered"): void {
    const createdAt = this.now()
    this.transaction(() => {
      if (command) this.db.prepare("UPDATE digital_employee_turns SET answer=? WHERE conversation_id=?").run(command,conversationId)
      this.finishAsk(askId, status)
      this.db.prepare("UPDATE digital_employee_asks SET answers_json=? WHERE id=?").run(JSON.stringify(answers), askId)
      const answered = this.getAsk(askId, conversationId)
      // 带回答的 ask 事件让已打开的页面把这张表单归入聊天记录，不必刷新。
      if (answered) this.insertEvent(conversationId, "ask", answered, createdAt)
      this.setConversationStatus(conversationId, "running")
      this.insertEvent(conversationId, "status", { status: "running" }, createdAt)
    })
  }

  /**
   * 把会话遗留的运行态收敛为「已中断」：运行中的助手消息、等待中的 ASK、会话状态与对应事件在同一事务里落库。
   * 返回被改写为中断的消息；会话没有遗留的运行态时不写入任何内容。
   */
  interrupt(conversationId: string): EmployeeMessage[] {
    const createdAt = this.now()
    return this.transaction(() => {
      this.db.prepare("DELETE FROM digital_employee_turns WHERE conversation_id=?").run(conversationId)
      const running = (this.db.prepare("SELECT id, conversation_id, client_message_id, role, content, status, quote_id, steps, elapsed_ms, created_at FROM digital_employee_messages WHERE conversation_id=? AND status='running' ORDER BY created_at, rowid")
        .all(conversationId) as Array<Record<string, unknown>>).map(messageRow)
      const pending = (this.db.prepare("SELECT id FROM digital_employee_asks WHERE conversation_id=? AND status='pending'").all(conversationId) as unknown[]).length
      if (running.length === 0 && pending === 0 && !this.isConversationActive(conversationId)) return []
      for (const message of running) {
        this.db.prepare("UPDATE digital_employee_messages SET status='interrupted' WHERE id=?").run(message.id)
        this.insertEvent(conversationId, "message", { ...message, status: "interrupted" }, createdAt)
      }
      this.cancelPendingAsks(conversationId)
      this.setConversationStatus(conversationId, "interrupted")
      this.insertEvent(conversationId, "status", { status: "interrupted" }, createdAt)
      return running
    })
  }

  getAsk(id: string, conversationId: string): EmployeeAsk | null {
    const row = this.db.prepare("SELECT id,conversation_id,message_id,request_id_json,payload_json,status,answers_json,created_at FROM digital_employee_asks WHERE id=? AND conversation_id=?")
      .get(id, conversationId) as Record<string, unknown> | undefined
    return row ? askRow(row) : null
  }

  pendingAsks(conversationId: string): EmployeeAsk[] {
    return this.asks(conversationId).filter(ask => ask.status === "pending")
  }

  asks(conversationId: string, messageIds?: string[]): EmployeeAsk[] {
    const filter = messageIds ? " AND (status='pending' OR message_id IN (" + messageIds.map(() => "?").join(",") + "))" : ""
    return (this.db.prepare("SELECT id,conversation_id,message_id,request_id_json,payload_json,status,answers_json,created_at FROM digital_employee_asks WHERE conversation_id=?" + filter + " ORDER BY created_at, id")
      .all(conversationId, ...(messageIds ?? [])) as Array<Record<string, unknown>>).map(askRow)
  }

  // Persist only public labels and a fixed reason for a withdrawn form.
  // A replayed daemon snapshot must not reopen it or emit duplicate events.
  closeForm(conversationId: string, messageId: string, note: FormNote) {
    this.transaction(() => {
      const existing = this.db.prepare(`SELECT id,status FROM digital_employee_asks
        WHERE conversation_id=? AND message_id=? AND request_id_json=? ORDER BY rowid DESC LIMIT 1`)
        .get(conversationId, messageId, JSON.stringify(note.id))
      if (existing && existing.status !== "pending") return
      const id = existing ? String(existing.id) : this.insertAsk(conversationId, messageId, note.id, {
        issue: note.kind, fields: note.questions?.map((title, i) => ({ name: "question_" + i, title, type: "string" })) ?? [],
      }, this.now()).id
      this.setAskStatus(conversationId, id, note.kind === "expired" ? "expired" : "unavailable")
      if (existing) {
        this.setConversationStatus(conversationId, "running")
        this.insertEvent(conversationId, "status", { status: "running" }, this.now())
      }
    })
  }

  // Keep the outgoing command durable until the owning daemon publishes
  // a matching request receipt. A terminal snapshot alone is not a receipt.
  settleAnswer(conversationId: string, messageId: string, requestId: string | number, acknowledged: boolean, action?: "decline" | "cancel") {
    this.transaction(() => {
      this.db.prepare("UPDATE digital_employee_turns SET answer=NULL WHERE conversation_id=? AND message_id=?").run(conversationId, messageId)
      const row = this.db.prepare(`SELECT id FROM digital_employee_asks WHERE conversation_id=? AND message_id=?
        AND request_id_json=? AND status='sending'`).get(conversationId, messageId, JSON.stringify(requestId))
      if (row) this.setAskStatus(conversationId, String(row.id), !acknowledged ? "unconfirmed" : action === "decline" ? "declined" : action === "cancel" ? "dismissed" : "submitted")
    })
  }

  // ACP v1 sends a turn-scoped warning without a request ID. Never attribute
  // it to an arbitrary individual response if several were submitted.
  droppedAnswer(conversationId: string, messageId: string) {
    this.transaction(() => {
      const rows = this.db.prepare(`SELECT id FROM digital_employee_asks WHERE conversation_id=? AND message_id=?
        AND status IN ('submitted','declined','dismissed')`).all(conversationId, messageId)
      for (const row of rows) this.setAskStatus(conversationId, String(row.id), rows.length === 1 ? "failed" : "unconfirmed")
    })
  }

  private setAskStatus(conversationId: string, id: string, status: EmployeeAsk["status"]) {
    this.db.prepare("UPDATE digital_employee_asks SET status=? WHERE conversation_id=? AND id=?").run(status, conversationId, id)
    const ask = this.getAsk(id, conversationId)
    if (ask && (status !== "cancelled" || (ask.payload as { codexAsync?: boolean } | null)?.codexAsync))
      this.insertEvent(conversationId, "ask", ask, this.now())
  }

  finishAsk(id: string, status: EmployeeAsk["status"]): void {
    this.db.prepare("UPDATE digital_employee_asks SET status=? WHERE id=? AND status='pending'").run(status, id)
  }

  private insertMessage(conversationId: string, role: EmployeeMessage["role"], content: string, status: EmployeeMessage["status"], clientMessageId: string | undefined, createdAt: number): EmployeeMessage {
    const id = randomUUID()
    this.db.prepare("INSERT INTO digital_employee_messages(id,conversation_id,client_message_id,role,content,status,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(id, conversationId, clientMessageId ?? null, role, content, status, createdAt)
    return { id, conversationId, role, content, status, createdAt }
  }

  private insertEvent(conversationId: string, type: EmployeeEvent["type"], payload: unknown, createdAt: number): number {
    const result = this.db.prepare("INSERT INTO digital_employee_events(conversation_id,type,payload_json,created_at) VALUES(?,?,?,?)")
      .run(conversationId, type, JSON.stringify(payload), createdAt)
    return Number(result.lastInsertRowid)
  }

  private insertAsk(conversationId: string, messageId: string, requestId: number | string, payload: unknown, createdAt: number): EmployeeAsk {
    const id = randomUUID()
    this.db.prepare("INSERT INTO digital_employee_asks(id,conversation_id,message_id,request_id_json,payload_json,status,created_at) VALUES(?,?,?,?,?,'pending',?)")
      .run(id, conversationId, messageId, JSON.stringify(requestId), JSON.stringify(payload), createdAt)
    return { id, conversationId, messageId, requestId, payload, status: "pending", answers: [], createdAt }
  }

  private messageById(id: string): EmployeeMessage | null {
    const row = this.db.prepare("SELECT id, conversation_id, client_message_id, role, content, status, quote_id, steps, elapsed_ms, created_at FROM digital_employee_messages WHERE id=?")
      .get(id) as Record<string, unknown> | undefined
    return row ? messageRow(row) : null
  }

  /** 会话仍在运行或等待输入（尚未回到空闲、中断）。 */
  private isConversationActive(conversationId: string): boolean {
    const row = this.db.prepare("SELECT status FROM digital_employee_conversations WHERE id=?").get(conversationId) as { status?: unknown } | undefined
    return row?.status === "running" || row?.status === "waiting_input"
  }

  private cancelPendingAsks(conversationId: string): void {
    const rows = this.db.prepare("SELECT id,status FROM digital_employee_asks WHERE conversation_id=? AND status IN ('pending','sending')").all(conversationId)
    for (const row of rows) this.setAskStatus(conversationId, String(row.id), row.status === "sending" ? "unconfirmed" : "cancelled")
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.db.close() }
    finally {
      // 锁在数据库句柄之后放掉：下一个进程接手并收敛时，本进程已经不会再写库。
      const lock = this.lock
      this.lock = null
      lock?.close()
    }
  }
}

function conversationRow(row: Record<string, unknown>): EmployeeConversation {
  return {
    ...(row.parent_id && row.fork_id ? { parentId: String(row.parent_id), forkId: String(row.fork_id) } : {}),
    ...(row.cwd ? { cwd: String(row.cwd) } : {}),
    ...(row.settings_at ? { settingsAt: Number(row.settings_at) } : {}),
    ...(row.thought ? { thought: String(row.thought) } : {}),
    ...(row.manual_unread ? { manualUnread: String(row.manual_unread) } : {}),
    ...(row.context_size ? { usage: { used: Number(row.context_used), size: Number(row.context_size) } } : {}),
    ...(row.reply_at ? { replyAt: Number(row.reply_at), replyPreview: singleLine(attachmentSummary(String(row.reply_preview ?? ""))) } : {}),
    ...(row.pinned ? { pinned: true } : {}), ...(row.archived ? { archived: true } : {}), ...(row.model ? { model: String(row.model) } : {}), id: String(row.id), ownerId: Number(row.owner_id), agentId: String(row.agent_id), title: String(row.title), status: row.status as EmployeeConversationStatus, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) }
}
/** 会话列表的行：在会话字段之外带上最近文本与已结束回复，库里没有取到对应消息的字段不带。 */
function conversationListRow(row: Record<string, unknown>): EmployeeConversation {
  const preview = typeof row.preview === "string" ? singleLine(attachmentSummary(row.preview)) : ""
  return {
    ...conversationRow(row),
    ...(typeof row.read_reply_id === "string" ? { readReplyId: row.read_reply_id } : {}),
    ...(typeof row.queue_stamp === "string" ? { queueStamp: row.queue_stamp } : {}),
    ...(row.last_status === "failed" ? { lastFailed: true } : {}),
    ...(preview ? { preview } : {}),
    ...(typeof row.last_reply_id === "string" ? { lastReplyId: row.last_reply_id } : {}),
  }
}
/** 折成单行：连续的空白（换行、制表符、全角空格等）压成一个空格，并去掉首尾空白。 */
function attachmentSummary(text: string) {
  if (!text.startsWith("附件（工作目录相对路径）：")) return text
  const names: string[] = []
  const body = text.replace(/^附件（工作目录相对路径）：附件\/[a-f0-9-]{36}\/([^\r\n]+)/gm, (_, name: string) => {
    names.push(name)
    return ""
  }).trim()
  return body || names.map(name => "[附件] " + name).join(" · ")
}

// Extract the request locally. Quoted passages, upload IDs and greetings rarely identify the task.
function suggestTitle(text: string) {
  const plain = attachmentSummary(text).replace(/^\s*>.*$/gm, "").trim()
  const line = singleLine(plain || attachmentSummary(text))
  const topic = line.replace(/^#{1,6}\s+/, "").replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^(?:你好[，,！! ]*|麻烦你?|能不能|可以帮我|请你帮我|请帮我|帮我|我想请你)+\s*/, "")
    .split(/[。！？!?；;]/, 1)[0]!.trim()
  const chars = Array.from(topic || line || "新会话")
  return chars.length > 28 ? chars.slice(0, 27).join("") + "…" : chars.join("")
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}
function messageRow(row: Record<string, unknown>): EmployeeMessage {
  const steps = row.steps ? employeeSteps.safeParse(decodeJson(row.steps)) : undefined
  return {
    ...(row.quote_id ? { quoteId: String(row.quote_id) } : {}),
    ...(steps && steps.success ? { steps: steps.data } : {}),
    id: String(row.id), conversationId: String(row.conversation_id),
    ...(typeof row.client_message_id === "string"
      ? row.client_message_id.startsWith("desktop:") ? { desktop: true as const } : { clientMessageId: row.client_message_id }
      : {}),
    ...(typeof row.elapsed_ms === "number" ? { elapsedMs: row.elapsed_ms } : {}),
    role: row.role as EmployeeMessage["role"], content: String(row.content), status: row.status as EmployeeMessage["status"], createdAt: Number(row.created_at),
  }
}
function eventRow(row: Record<string, unknown>): EmployeeEvent {
  let payload: unknown = null
  try { payload = JSON.parse(String(row.payload_json)) } catch { /* 损坏 payload 不回显原始 JSON */ }
  return { id: Number(row.id), type: row.type as EmployeeEvent["type"], payload, createdAt: Number(row.created_at) }
}
/** 解一条 JSON 文本列：损坏时返回 null，不抛错，也不回显原始文本。 */
function decodeJson(raw: unknown): unknown {
  try { return JSON.parse(String(raw)) } catch { return null }
}
/** 回答列只接受「字符串数组的数组」，其余一律当作没有回答。 */
function decodeAnswers(raw: unknown): string[][] {
  const value = decodeJson(raw)
  if (!Array.isArray(value)) return []
  return value.map(item => Array.isArray(item) ? item.filter((entry): entry is string => typeof entry === "string") : [])
}
function askRow(row: Record<string, unknown>): EmployeeAsk {
  // requestId 只在解出数字或字符串时采用，记录损坏时为 null：一条坏记录不能让整个消息接口变成 500。
  const requestId = decodeJson(row.request_id_json)
  return {
    id: String(row.id), conversationId: String(row.conversation_id), messageId: String(row.message_id),
    requestId: typeof requestId === "number" || typeof requestId === "string" ? requestId : null,
    payload: decodeJson(row.payload_json), status: row.status as EmployeeAsk["status"], createdAt: Number(row.created_at),
    answers: decodeAnswers(row.answers_json),
  }
}
