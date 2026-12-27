import { stripRustComments } from "./wire-constant-readers.mjs"

export function renderNativeReviewLedger(read, { compact, has, need }) {
  const root = "desktop/native/rust/codevalanche-"
  const workspace = root + "agent-runtime/src/workspace/"
  const source = file => compact(stripRustComments(read(file)))
  const writer = source(workspace + "review.rs")
  const ledger = source(workspace + "ledger.rs")
  has(ledger, 'include_str!("schemas.json")')
  has(ledger, 'codevalanche_projects::studio::history::parse_schema(schema(name),raw)')
  has(source(root + "projects/src/studio_history.rs"), "let length = text.chars().count();")
  has(source(root + "ai-transport/src/lib.rs"), "pub fn zod_len(value: &str) -> usize { value.chars().count() }")
  need(/pubusecodevalanche_ai_transport::\{[^}]*\bzod_len,/u.test(source(root + "ai-connections/src/connections.rs")), "review scalar unit")
  has(writer, 'let value=ledger::parse("review",&entry)?;')
  has(writer, 'e=refined(e).map_err(|_|invalid(message))?;')
  has(writer, 'Ok((if revision{200}else{201},entry))')
  has(writer, 'e["id"]=json!(id);e["commentId"]=json!(thread);e["revision"]=json!(prior["revision"].as_u64().unwrap_or(1)+1);e["deleted"]=json!(body["op"]=="delete");')
  has(writer, '"id":id,"workspaceId":m["id"],"runId":body["runId"],"path":path,"kind":if comment{"comment"}else{"decision"},"decision":if comment{Value::Null}else{body["decision"].clone()},"commentId":if comment{json!(id)}else{Value::Null},"revision":1,"deleted":false')
  has(writer, 'e["createdAt"]=json!(created);e["comment"]=text.as_ref().map_or(Value::Null,|v|json!(v));')
  has(writer, 'let path=body["path"].as_str().unwrap().trim().replace(\'\\\\\',"/");')
  has(writer, '["kind","op","commentId","expectedRevision"]')
  has(writer, '["kind","op","commentId","expectedRevision","comment"]')
  has(writer, '["kind","runId","path","scope","hunkId","diffSha256","comment"]')
  has(writer, '["runId","path","decision","scope","operationId","hunkId","diffSha256","reason"]')
  const schema = JSON.parse(read(workspace + "schemas.json")).review
  const p = schema?.properties
  const fields = "id workspaceId runId path kind decision comment commentId revision deleted scope operationId hunkId diffSha256 reason createdAt".split(" ")
  const exact = (a,b) => JSON.stringify(a) === JSON.stringify(b)
  need(schema?.type === "object" && p && exact(Object.keys(p).sort(), [...fields].sort()) &&
    exact(schema.required, ["id","workspaceId","runId","path","createdAt"]), "review fields")
  const keywords = (rule, ...keys) => {
    need(rule && exact(Object.keys(rule).sort(), keys.sort()), "unexpected review keyword " + keys.join(", "))
  }
  keywords(schema, "$schema", "type", "properties", "required")
  keywords(p.revision, "default", "type", "exclusiveMinimum", "maximum")
  keywords(p.deleted, "default", "type")
  need(p.createdAt.format === "date-time", "review timestamp")
  const nullable = (key, field) => {
    keywords(field, "anyOf", "default")
    keywords(field.anyOf?.[1], "type")
    need(field?.default === null && field.anyOf?.length === 2 && field.anyOf[1].type === "null", key)
    return field.anyOf[0]
  }
  const int = n => {
    need(Number.isSafeInteger(n) && n > 0, "review bound")
    return n
  }
  const bounds = Object.fromEntries(["runId","path","comment"].map(key => {
    const field = writer.split('body["' + key + '"].as_str()').slice(1).map(s =>
      /^[^.]*?\.(?:is_none_or|filter)\(\|s\|!?s\.is_empty\(\)(?:\|\||&&)codevalanche_ai_connections::zod_len\(s\)(?:>|<=)(\d+)\)/u.exec(s)).filter(Boolean)
    const check = key === "comment" ? ".filter(|s|!s.is_empty()&&codevalanche_ai_connections::zod_len(s)<=" :
      ".is_none_or(|s|s.is_empty()||codevalanche_ai_connections::zod_len(s)>"
    need(field.length === 1 && field[0][0].startsWith(check), "review request " + key)
    return [key, int(Number(field[0][1]))]
  }))
  const literal = JSON.stringify
  const choices = { kind: ["decision","comment"], decision: ["accepted","rejected"], scope: ["file","hunk","operation"] }
  need(p.kind.default === "decision" && p.scope.default === "file" && p.deleted.default === false &&
    p.deleted.type === "boolean" && p.revision.default === 1 && p.revision.type === "integer" &&
    p.revision.maximum === Number.MAX_SAFE_INTEGER && p.revision.exclusiveMinimum === 0, "review defaults")
  const patterns = {}
  function rowField(key) {
    if (key === "revision") return "z.number().int().gt(nativeFields.revision.exclusiveMinimum).max(nativeFields.revision.maximum)"
    if (key === "deleted") return "z[nativeFields.deleted.type]()"
    const maybe = ["decision","comment","commentId","operationId","hunkId","diffSha256","reason"].includes(key)
    const field = maybe ? nullable(key, p[key]) : p[key]
    const rule = "nativeFields." + key + (maybe ? ".anyOf[0]" : "")
    need(field.type === "string", key)
    if (choices[key]) {
      keywords(field, "type", "enum", ...(maybe ? [] : ["default"]))
      need(exact(choices[key], field.enum), key)
      return "z.enum(" + rule + ".enum)" + (maybe ? ".nullable()" : "")
    }
    let code = "z[" + rule + ".type]()"
    if (["diffSha256","hunkId","createdAt"].includes(key)) {
      keywords(field, "type", "pattern", ...(key === "createdAt" ? ["format"] : []))
      need(field.pattern?.startsWith("^") && field.pattern.endsWith("$"), key)
      patterns[key] = "new RegExp(" + rule + ".pattern satisfies " + literal(field.pattern) + ")"
      const pattern = key === "hunkId" ? "HUNK_ID_PATTERN" : key === "diffSha256" ? "SHA256_PATTERN" : patterns[key]
      code += ".regex(" + pattern + ")"
    } else {
      keywords(field, "type", ...(key === "reason" ? [] : ["minLength"]),
        ...(["comment","reason","path"].includes(key) ? ["maxLength"] : []))
      if (key !== "reason") {
        need(field.minLength === 1, key)
        code += ".min(" + rule + ".minLength)"
      }
      if (["comment","reason","path"].includes(key)) code += ".refine(text => fits(text, " + rule + ".maxLength satisfies " + int(field.maxLength) + "))"
    }
    return code + (maybe ? ".nullable()" : "")
  }
  const shape = fields.map(key => "  " + key + ": " + rowField(key) +
    (key === "path" || key === "runId" ? "" : ".optional()") + ",").join("\n")
  return `// Generated by scripts/contracts/generate-project-reads.mjs. Do not edit.
import { z } from "zod"
import { reviewHttpStatus, reviewLedgerSchema, reviewWire } from "./review-replies.ts"

// GET uses the compiled ledger field rules. Keep old rows sparse and
// apply defaults only where the existing projection already does so.
const nativeFields = reviewLedgerSchema.properties

export const HUNK_ID_PATTERN = ${patterns.hunkId}
export const SHA256_PATTERN = ${patterns.diffSha256}
const [revision, create] = reviewHttpStatus.Saved
export const reviewStatus = { list: reviewHttpStatus.Ledger[0], revision, create } as const
const limits = ${literal(bounds)}

// Both the writer and the ledger count Unicode scalar values.
function fits(text: string, limit: number) {
  return text.length <= limit * 2 && !/[\\uD800-\\uDFFF]/u.test(text) && Array.from(text).length <= limit
}

export function acceptsReviewText(field: keyof typeof limits, value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && fits(value, limits[field])
}

// The read model also accepts older sparse rows. New receipts require an identity,
// timestamp and revision, independently of the shape accepted on a ledger read.
const row = z.object({
${shape}
})
export type ReviewRow = z.infer<typeof row>
export type ReviewChoice = NonNullable<ReviewRow["decision"]>

export function isReviewRow(value: unknown, workspaceId: string): value is ReviewRow {
  const item = row.safeParse(value).data
  if (!item || (item.workspaceId !== undefined && item.workspaceId !== workspaceId)) return false
  const { kind, id, scope, decision, hunkId, diffSha256, operationId, comment, deleted } = item
  if (kind === "comment") {
    return typeof id === "string" && (scope === undefined || scope === "hunk") &&
      hunkId != null && diffSha256 != null && operationId == null && decision == null &&
      (deleted === true && comment == null || typeof comment === "string" && comment.trim().length > 0)
  }
  if (comment != null || decision == null) return false
  return scope === "hunk"
    ? hunkId != null && diffSha256 != null && operationId == null
    : hunkId == null
}

export function readReviewConfirmation(
  response: Response, payload: Record<string, unknown>, workspaceId: string, status: typeof reviewStatus.create | typeof reviewStatus.revision,
): ReviewRow | null {
  const entry = reviewWire.Saved.safeParse(payload).data?.decision
  if (!response.ok || response.status !== status || payload.ok !== true || payload.error != null ||
      payload.code != null || payload.errorCode != null || payload.decisions !== undefined ||
      (payload.workspaceId !== undefined && payload.workspaceId !== workspaceId) ||
      !isReviewRow(entry, workspaceId) || entry.workspaceId !== workspaceId ||
      !entry.id?.trim() || !entry.createdAt || entry.revision === undefined ||
      (status === reviewStatus.revision && entry.id === entry.commentId)) return null
  return entry
}
`
}
