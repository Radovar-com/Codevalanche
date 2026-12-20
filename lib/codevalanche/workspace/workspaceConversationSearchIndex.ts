import fs from "node:fs/promises"
import { setImmediate } from "node:timers/promises"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { normalizeConversationSearchNeedle } from "./workspaceConversationSearchText.ts"
import type { CodevalancheWorkspaceRunConversationMessage as Message } from "./workspaceConversationMessages.ts"
import {
  prepareContainedCodevalancheMetadataWritePath,
  resolveCodevalancheWorkspaceInternalMetadataPath as metadata,
} from "./workspaceInternalMetadataPath.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { withRecoverableFileLock } from "./recoverableFileLock.ts"

// A disposable, workspace-bound derivative. Transcripts and their HEADs remain
// authoritative. Dirty is committed before a message mutation, so a crash at
// either publication boundary forces a rebuild instead of serving stale rows.
const FILE = "conversation-search-v1.sqlite"
const VERSION = "3"
type Scope = {
  workspaceId: string
  workspaceRoot: string
  session?: import("../session/sessionTypes.ts").SessionContext
  tenantContext?: import("./workspaceTenantContext.ts").CodevalancheWorkspaceTenantContext
}
/**
 * Where a rebuild reads the authoritative transcripts and the conversations list from. The caller
 * (conversation search) passes them in, so this low-level index never imports the modules that
 * write through it: those imports closed two loops (messages → store → index → messages, and
 * conversations ↔ index).
 */
export type ConversationSearchSources = {
  listMessages(scope: Scope & { conversationId: string }): Promise<Message[]>
  listAllMessages(scope: Scope): Promise<Message[]>
  parseMessage(value: unknown): Message
  parseConversations(value: unknown): {
    conversations: ReadonlyArray<{ id: string; archived?: boolean; deletedAt?: string | null; internalVoiceParentConversationId?: string | null }>
  }
}
const checked = new Map<string, string>()
class CorruptSearchIndexError extends Error {}

async function stamp(file: string) {
  try {
    const s = await fs.stat(file, { bigint: true })
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent"
    throw error
  }
}
async function sourceStamp(scope: Scope) {
  return (
    await Promise.all(
      ["conversation-messages.json", "conversations.json", "archive-deletions.json"].map((name) =>
        stamp(metadata(scope.workspaceRoot, name)),
      ),
    )
  ).join("|")
}
async function locked<T>(
  scope: Scope,
  run: (db: DatabaseSync) => Promise<T>,
  repairRead = false,
): Promise<T> {
  const file = await prepareContainedCodevalancheMetadataWritePath({
    workspaceRoot: scope.workspaceRoot,
    relativeSegments: [FILE],
    refusalLabel: "Conversation search index",
  })
  return withCodevalancheWorkspaceMutationLock(`conversation-search:${file}`, () =>
    withRecoverableFileLock(
      {
        lockPath: `${file}.lock`,
        timeoutMs: 60_000,
        staleMs: 30_000,
        retryMs: 10,
        isLegacyOwnerAlive: () => false,
        createTimeoutError: () => new Error("Conversation search index lock timed out."),
      },
      async () => {
        // Revalidate after waiting for ownership; never follow a substituted link.
        metadata(scope.workspaceRoot, FILE)
        let db: DatabaseSync
        try {
          db = new DatabaseSync(file)
          const signature = await stamp(file)
          if (checked.get(file) !== signature && db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
            throw new Error("corrupt search index")
          db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
          if (get(db, "version") !== VERSION || get(db, "workspace") !== scope.workspaceId) {
            db.close()
            await fs.rm(file, { force: true })
            db = new DatabaseSync(file)
            initialize(db, scope)
          } else {
            const names = new Set(
              db
                .prepare("SELECT name FROM sqlite_master")
                .all()
                .map((row) => row.name),
            )
            if (
              [
                "messages",
                "grams",
                "shortgrams",
                "hidden",
                "messages_delete",
                "messages_insert",
                "messages_order",
                "messages_nul",
              ].some((name) => !names.has(name))
            )
              throw new Error("corrupt search index schema")
          }
        } catch (error) {
          // Only a corrupt SQLite derivative is replaceable; path and permission
          // failures must remain refusals, never be treated as absent transcripts.
          try {
            db!.close()
          } catch {
            /* construction may not have completed */
          }
          if (!isCodevalancheReplaceableSearchIndexError(error)) throw error
          await fs.rm(file, { force: true })
          db = new DatabaseSync(file)
          initialize(db, scope)
        }
        db.exec("PRAGMA mmap_size=268435456; PRAGMA cache_size=-8192")
        try {
          try {
            return await run(db)
          } catch (error) {
            if (!repairRead || !(error instanceof CorruptSearchIndexError)) throw error
            db.close()
            await fs.rm(file, { force: true })
            db = new DatabaseSync(file)
            initialize(db, scope)
            return await run(db)
          }
        } finally {
          db.close()
          if (checked.size >= 32) checked.delete(checked.keys().next().value!)
          checked.set(file, await stamp(file))
        }
      },
    ),
  )
}
function initialize(db: DatabaseSync, scope: Scope) {
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE messages (rowid INTEGER PRIMARY KEY, conversation TEXT NOT NULL, id TEXT NOT NULL,
      created TEXT NOT NULL, folded TEXT NOT NULL, message TEXT NOT NULL, has_nul INTEGER NOT NULL, UNIQUE(conversation,id));
    CREATE INDEX messages_conversation ON messages(conversation);
    CREATE INDEX messages_nul ON messages(has_nul);
    CREATE INDEX messages_order ON messages(created DESC,id,conversation);
    CREATE VIRTUAL TABLE grams USING fts5(folded, tokenize='trigram case_sensitive 1');
    CREATE VIRTUAL TABLE shortgrams USING fts5(terms, tokenize='ascii');
    CREATE TABLE hidden (id TEXT PRIMARY KEY);
    CREATE TRIGGER messages_delete AFTER DELETE ON messages BEGIN DELETE FROM grams WHERE rowid=old.rowid; DELETE FROM shortgrams WHERE rowid=old.rowid; END;
    CREATE TRIGGER messages_insert AFTER INSERT ON messages BEGIN INSERT INTO grams(rowid,folded) VALUES(new.rowid,new.folded); END;`)
  set(db, "version", VERSION)
  set(db, "workspace", scope.workspaceId)
  set(db, "dirty", "1")
}
function get(db: DatabaseSync, key: string) {
  return db.prepare("SELECT value FROM meta WHERE key=?").get(key)?.value
}
function set(db: DatabaseSync, key: string, value: string) {
  db.prepare("INSERT OR REPLACE INTO meta VALUES(?,?)").run(key, value)
}
async function transaction<T>(db: DatabaseSync, run: () => T | Promise<T>): Promise<T> {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = await run()
    db.exec("COMMIT")
    return result
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}
function gramTerm(value: string) {
  return "g" + [...value].map((char) => char.codePointAt(0)!.toString(16).padStart(6, "0")).join("")
}
function shortTerms(value: string) {
  const chars = [...value],
    terms = new Set<string>()
  for (let i = 0; i < chars.length; i++) {
    terms.add(gramTerm(chars[i]))
    if (i + 1 < chars.length) terms.add(gramTerm(chars[i] + chars[i + 1]))
  }
  return [...terms].join(" ")
}
function put(db: DatabaseSync, message: Message) {
  db.prepare("DELETE FROM messages WHERE conversation=? AND id=?").run(message.conversationId, message.id)
  if (db.prepare("SELECT 1 FROM hidden WHERE id=?").get(message.conversationId)) return
  db.prepare("INSERT INTO messages(conversation,id,created,folded,message,has_nul) VALUES(?,?,?,?,?,?)").run(
    message.conversationId,
    message.id,
    message.createdAt,
    normalizeConversationSearchNeedle(message.body),
    JSON.stringify(message),
    Number(message.body.includes("\0")),
  )
  db.prepare("INSERT INTO shortgrams(rowid,terms) VALUES(last_insert_rowid(),?)").run(
    shortTerms(normalizeConversationSearchNeedle(message.body)),
  )
}

async function putMessages(db: DatabaseSync, messages: readonly Message[]) {
  for (let index = 0; index < messages.length; index++) {
    put(db, messages[index])
    // Allow the native lock heartbeat to run during large rebuilds/imports.
    if (index % 64 === 63) await setImmediate()
  }
}

/** All store updates, including removals and CAS, pass their affected rows here. */
export function mutateConversationSearchIndex<T>(
  scope: Scope,
  mutation: () => Promise<{
    result: T
    remove: readonly { conversationId: string; id: string }[]
    put: readonly Message[]
  }>,
): Promise<T> {
  return locked(scope, async (db) => {
    const clean = get(db, "dirty") === "0"
    set(db, "dirty", "1")
    const delta = await mutation()
    if (clean)
      await transaction(db, async () => {
        for (const row of delta.remove)
          db.prepare("DELETE FROM messages WHERE conversation=? AND id=?").run(row.conversationId, row.id)
        await putMessages(db, delta.put)
        set(db, "dirty", "0")
      })
    return delta.result
  })
}

/** Visibility mutations remove derivative rows before acknowledging the edit. */
export function mutateConversationSearchVisibility<T>(
  scope: Scope & { conversationId: string; hidden: boolean },
  mutation: () => Promise<T>,
): Promise<T> {
  return locked(scope, async (db) => {
    const clean = get(db, "dirty") === "0"
    set(db, "dirty", "1")
    const result = await mutation()
    await transaction(db, async () => {
      if (scope.hidden) {
        db.prepare("DELETE FROM messages WHERE conversation=?").run(scope.conversationId)
        db.prepare("INSERT OR IGNORE INTO hidden VALUES(?)").run(scope.conversationId)
      }
      // Shown again: the id stays in `hidden` until the next search, which re-reads exactly the
      // conversations that left it (see readConversationSearchIndexPage), so this edit reads no
      // transcript and the index never imports the message module.
      if (clean) set(db, "dirty", "0")
    })
    return result
  })
}

async function hiddenIds(scope: Scope, sources: ConversationSearchSources) {
  const read = async (name: string) => {
    try {
      return JSON.parse(await fs.readFile(metadata(scope.workspaceRoot, name), "utf8"))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  }
  const [raw, deleted] = await Promise.all([read("conversations.json"), read("archive-deletions.json")])
  const entries = raw === null ? [] : sources.parseConversations(raw).conversations
  if (raw !== null && raw.workspaceId !== scope.workspaceId)
    throw new Error("Conversation search workspace mismatch.")
  if (
    deleted !== null &&
    (!Array.isArray(deleted) || deleted.some((row) => typeof row.conversationId !== "string"))
  )
    throw new Error("Conversation search deletion metadata malformed.")
  return new Set<string>([
    ...entries
      .filter((row) => row.archived || row.deletedAt || row.internalVoiceParentConversationId)
      .map((row) => row.id),
    ...(deleted ?? []).map((row: { conversationId: string }) => row.conversationId),
  ])
}

export async function readConversationSearchIndexPage(
  scope: Scope & { query: string; offset: number; limit: number; sources: () => Promise<ConversationSearchSources> },
) {
  let loaded: ConversationSearchSources | null = null
  const sources = async () => (loaded ??= await scope.sources())
  return locked(
    scope,
    async (db) => {
      const source = await sourceStamp(scope)
      if (get(db, "dirty") !== "0" || get(db, "source") !== source) {
        const hidden = await hiddenIds(scope, await sources())
        const oldHidden = new Set(
          db
            .prepare("SELECT id FROM hidden")
            .all()
            .map((row) => String(row.id)),
        )
        const previous = String(get(db, "source") ?? "").split("|")[0]
        const rebuild = get(db, "dirty") !== "0" || previous !== source.split("|")[0]
        const messages = rebuild
          ? await (await sources()).listAllMessages(scope)
          : (
              await Promise.all(
                [...oldHidden]
                  .filter((id) => !hidden.has(id))
                  .map(async (conversationId) => (await sources()).listMessages({ ...scope, conversationId })),
              )
            ).flat()
        await transaction(db, async () => {
          if (rebuild) db.exec("DELETE FROM messages")
          db.exec("DELETE FROM hidden")
          for (const id of hidden) {
            db.prepare("INSERT INTO hidden VALUES(?)").run(id)
            db.prepare("DELETE FROM messages WHERE conversation=?").run(id)
          }
          await putMessages(db, messages)

          set(db, "source", source)
          set(db, "dirty", "0")
        })
      }
      const tokens = [
        ...new Set(normalizeConversationSearchNeedle(scope.query).split(/\s+/u).filter(Boolean)),
      ]
      if (tokens.length === 0) return { messages: [] as Message[], totalMatches: 0 }
      const args: SQLInputValue[] = [],
        filters: string[] = []
      const quote = (token: string) => '"' + token.replaceAll('"', '""') + '"'
      const long = tokens.filter((token) => [...token].length >= 3 && !token.includes("\0"))
      const short = tokens.filter((token) => !long.includes(token))
      if (long.length) {
        // NUL terminates the FTS tokenizer: such rows also take the exact path.
        filters.push(
          "m.rowid IN (SELECT rowid FROM grams WHERE grams MATCH ? UNION SELECT rowid FROM messages WHERE has_nul=1 AND " +
            long.map(() => "instr(folded,?)>0").join(" AND ") +
            ")",
        )
        args.push(long.map(quote).join(" AND "), ...long)
      }
      if (short.length) {
        filters.push("m.rowid IN (SELECT rowid FROM shortgrams WHERE shortgrams MATCH ?)")
        args.push(short.map((token) => quote(gramTerm([...token].slice(0, 2).join("")))).join(" AND "))
        for (const token of short.filter((token) => [...token].length > 2)) {
          filters.push("instr(m.folded,?)>0")
          args.push(token)
        }
      }
      const where = filters.join(" AND ")
      // Materialize candidates once: counting and paging must not repeat a
      // potentially broad FTS phrase walk. Only ids and scores occupy temp RAM.
      db.exec("CREATE TEMP TABLE matches(id INTEGER PRIMARY KEY, relevance INTEGER NOT NULL DEFAULT 0)")
      db.prepare(
        `INSERT INTO matches(id) SELECT m.rowid FROM messages m INDEXED BY messages_order WHERE ${where}`,
      ).run(...args)
      const totalMatches = Number(db.prepare("SELECT count(*) AS count FROM matches").get()!.count)
      const phrase = tokens.join(" ")
      if (tokens.length > 1) {
        if (phrase.includes("\0"))
          db.prepare(
            "UPDATE matches SET relevance=1 WHERE id IN (SELECT rowid FROM messages WHERE has_nul=1 AND instr(folded,?)>0)",
          ).run(phrase)
        else
          db.prepare(
            "UPDATE matches SET relevance=1 WHERE id IN (SELECT rowid FROM grams WHERE grams MATCH ? UNION SELECT rowid FROM messages WHERE has_nul=1 AND instr(folded,?)>0)",
          ).run(quote(phrase), phrase)
      }
      const rows = db
        .prepare(
          `SELECT message,conversation,id,created,folded FROM messages WHERE rowid IN (
      SELECT m.rowid FROM messages m INDEXED BY messages_order JOIN matches ON matches.id=m.rowid
      ORDER BY matches.relevance DESC,m.created DESC,m.id COLLATE BINARY,m.conversation COLLATE BINARY LIMIT ? OFFSET ?)`,
        )
        .all(scope.limit, scope.offset)
      // The outer lookup is unordered; restore the small selected page's order.
      const parseMessage = rows.length ? (await sources()).parseMessage : null
      const pageMessages = rows.map((row) => {
        try {
          const message = parseMessage!(JSON.parse(String(row.message)))
          if (
            message.id !== row.id ||
            message.conversationId !== row.conversation ||
            message.createdAt !== row.created ||
            normalizeConversationSearchNeedle(message.body) !== row.folded
          )
            throw new Error("index binding mismatch")
          return message
        } catch (cause) {
          throw new CorruptSearchIndexError("Conversation search index row is malformed.", { cause })
        }
      })
      const ranks = new Map(
        pageMessages.map((message) => [
          message,
          tokens.length > 1 && normalizeConversationSearchNeedle(message.body).includes(phrase) ? 1 : 0,
        ]),
      )
      pageMessages.sort(
        (left, right) =>
          ranks.get(right)! - ranks.get(left)! ||
          Buffer.compare(Buffer.from(right.createdAt), Buffer.from(left.createdAt)) ||
          Buffer.compare(Buffer.from(left.id), Buffer.from(right.id)) ||
          Buffer.compare(Buffer.from(left.conversationId), Buffer.from(right.conversationId)),
      )
      return { messages: pageMessages, totalMatches }
    },
    true,
  )
}

/**
 * Defect 4 (3 Dec 2026): whether opening the search index failed because the
 * SQLite derivative itself is corrupt, the only case where it is deleted and
 * rebuilt. A file-system code (access denied, busy, missing folder) is never
 * corruption, whatever its message or path says; SQLite's own errors are
 * still recognised by their fixed wording.
 */
export function isCodevalancheReplaceableSearchIndexError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  if (typeof code === "string" && code && code !== "ERR_SQLITE_ERROR") return false
  return /corrupt search index|malformed|not a database|no such table|no such column/i.test(error.message)
}
