import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { activityRepliesOutput, renderActivityReplies } from "../../scripts/contracts/generate-activity-replies.mjs"
import { panelSource, panelOutput, renderPanel } from "../../scripts/contracts/generate-panel-reads.mjs"
import * as replies from "../../app/studio/_components/codevalancheStudioActivityReplies.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const render = (file, before, after, regenerate = false) => {
  const source = read(file)
  assert.ok(source.includes(before), "stale fixture " + before)
  return () => renderActivityReplies(path => {
    if (path === file) return source.replace(before, after)
    if (regenerate && file === panelSource && path === panelOutput) {
      return renderPanel(JSON.parse(source.replace(before, after)))
    }
    return read(path)
  })
}
const native = "desktop/native/rust/codevalanche-"
const context = native + "conversations/src/activity_context/mod.rs"
const http = native + "conversations/src/conversation_http.rs"
const errors = native + "conversations/src/http.rs"
const notifications = panelSource
const boundary = native + "workspace-github/src/boundary.rs"
const model = native + "github/src/model.rs"
const panel = "app/studio/_components/CodevalancheStudioActivityInbox.tsx"
const hook = "app/studio/_components/useCodevalancheStudioActivityContext.ts"

test("the activity reader is the deterministic native projection", () => {
  assert.equal(renderActivityReplies(read), read(activityRepliesOutput))
})
test("document code points, edit UTF-16, query size and response size remain distinct", () => {
  const policy = JSON.parse(read(activityRepliesOutput).match(/^const activityReplyPolicy = (\{[\s\S]*?^\}) as const$/mu)[1])
  assert.equal(policy.documentCodePoints.notes, 12000)
  assert.equal(policy.mutationUtf16.text, 12000)
  assert.equal(policy.inbox.trimmedAddressUtf16, 160)
  assert.equal(policy.inbox.maxItems, 50)
  assert.equal(policy.inbox.requestedItems, 40)
  assert.deepEqual(policy.refusals, { invalid: 400, missing: 404, conflict: 409, corrupt: 500 })
})
test("native nested conflict details and legacy flat revisions reach the same failure path", () => {
  const scope = { workspaceId: "w", conversationId: "c" }
  const failure = { ok: false, error: "changed", errorCode: "changed" }
  for (const shape of [{ details: { currentRevision: 3 } }, { currentRevision: 3 }]) {
    const reply = replies.readActivityContext({ ...failure, ...shape }, scope)
    assert.equal(reply.currentRevision, 3)
    assert.equal(reply.context, undefined)
    assert.equal(reply.errorCode, "changed")
  }
  for (const currentRevision of [2 ** 53, -1, "3", 1.5]) {
    assert.equal(replies.readActivityContext({ ...failure, details: { currentRevision } }, scope).currentRevision, undefined)
  }
})
test("a refusal code cannot be mistaken for an empty inbox or successful summary", () => {
  const page = { ok: true, code: "request_invalid", items: [], pullRequest: { number: 2, state: "open", draft: false, title: "" } }
  assert.equal(replies.readActivityInbox(page, "w", "c"), null)
  assert.equal(replies.readConversationPullRequest(page, "w", 2), null)
})

test("a renamed PR member cannot produce a conversation summary", () => {
  const pr = { number: 2, state: "open", draft: false, title: "Work" }
  assert.ok(replies.readConversationPullRequest({ ok: true, pullRequest: pr }, "w", 2))
  assert.equal(replies.readConversationPullRequest({ ok: true, request: pr }, "w", 2), null)
})

const changed = [
  [context, "c.notes.code_points() > 12000", "c.notes.code_points() > 12001", '"notes": 12001'],
  [context, "p.label.code_points() > 300", "p.label.code_points() > 299", '"pinLabel": 299'],
  [context, "m.label.code_points() > 300", "m.label.code_points() > 301", '"markerLabel": 301'],
  [context, "m.excerpt.code_points() > 1000", "m.excerpt.code_points() > 900", '"excerpt": 900'],
  [notifications, '"trimmedAddressUtf16":160', '"trimmedAddressUtf16":158', '"trimmedAddressUtf16": 158'],
  [panel, 'limit: "40"', 'limit: "39"', '"requestedItems": 39'],
  [boundary, "digits(s, 10)", "digits(s, 9)", '"maxNumber": 999999999'],
]
for (const [file, before, after, expected] of changed) {
  test("regenerates when " + before + " changes", () => {
    const output = render(file, before, after, true)()
    assert.ok(output.includes(expected))
    assert.notEqual(output, read(activityRepliesOutput))
  })
}
const refused = [
  [context, "validate(&doc, wid)?;", ""],
  [context, "Ok(snapshot(&doc, &account, &cid, &messages))", "Ok(snapshot(&doc, &cid, &account, &messages))"],
  [notifications, '[401,403,405,500]', '[401,403,405,200]'],
  [native + "workspace-github/src/lib.rs", 'detail["reviewComments"] = comments;', 'detail["title"] = comments;'],
  [native + "workspace-github/src/lib.rs", '{"provider_failed"}else', '{"failed"}else'],
  [context, "pub account_id: String,", "pub account_uid: String,"],
  [context, "pub notes: JsString,", "pub notes: String,"],
  [context, "pub revision: u64,", "pub revision: u64,\n    pub more: String,"],
  [context, "pub revision: u64,", "pub revision: u64,\n    pub revision: u64,"],
  [context, "pub source_message_id: Option<String>,", "pub source_message_id: String,"],
  [context, "pub available: bool,", "pub available: Option<bool>,"],
  [context, "pub start_offset: usize,", "pub start_offset: u64,"],
  [context, "#[serde(flatten)]", "#[serde(skip)]"],
  [context, "pub id: String,", '#[serde(rename = "key")]\n    pub id: String,'],
  [context, "pub struct Recap {", "pub struct Recap {\n}\npub struct Recap {"],
  [context, "workspace_id: doc.workspace_id.clone()", "workspace_id: cid.into()"],
  [context, "c.notes.code_points() > 12000", "c.notes.len() > 12000 /* c.notes.code_points() > 12000 */"],
  [context, "c.notes.code_points() > 12000", "c.notes.code_points() >= 12000"],
  [context, "c.notes.code_points() > 12000", "c.notes.code_points() > 0"],
  [context, "c.notes.code_points() > 12000", "c.notes.code_points() > 9007199254740992"],
  [context, "c.markers.len() >= 100", "c.markers.len() >= 99"],
  [context, "p.label.is_empty()", "false"],
  [context, "m.end_offset == 0", "m.end_offset == 1"],
  [context, '"ready"', '"loaded"'],
  [context, '"highlight", "underline"', '"highlight", "bold"'],
  [context, '"yellow", "green"', '"yellow", "yellow"'],
  [context, "end_offset <= start_offset", "end_offset < start_offset"],
  [context, "text.len() > 12000", "text.code_points() > 12000"],
  [context, "id.encode_utf16().count() > max", "id.chars().count() > max"],
  [context, "c.notes = text;", "c.notes = text.trim();"],
  [context, "a.project_instructions = text;", "a.project_instructions = text.trim();"],
  [context, ".checked_add(1)", ".checked_add(2)"],
  [context, "patch.expected_revision > 9_007_199_254_740_991", "patch.expected_revision > 1000"],
  [context, "Error::new(409,", "Error::new(412,"],
  [context, '"currentRevision":doc.revision', '"otherRevision":doc.revision'],
  [native + "conversation-import/src/js_string.rs", "char::decode_utf16(self.0.iter().copied()).count()", "self.0.len()"],
  [native + "conversations/src/conversation_http/wire.rs", ' => "context"', ' => "snapshot"'],
  [http, "wire::saved(&snapshot)", "wire::loaded(&snapshot)"],
  [http, '(RouteId::ActivityContext, "PATCH")', '(RouteId::ActivityContext, "POST")'],
  [errors, 'value["details"] = details', 'value["debug"] = details'],
  [errors, 'value["errorCode"]', 'value["code"]'],
  [notifications, '"conversationTitle":{"type":"string"}', '"conversationTitle":{"type":"boolean"}'],
  [notifications, '"runId":{"type":["string","null"]}', '"runId":{"type":"string"}'],
  [notifications, '"status":{"enum"', '"new":{"type":"boolean"},"status":{"enum"'],
  [notifications, '"needs_attention","working"', '"other","working"'],
  [notifications, '"waitingFor":{"const":"input"}', '"waitingFor":{"const":"approval"}'],
  [notifications, '"trimmedAddressUtf16":160', '"trimmedAddressScalars":160'],
  [notifications, '"maxItems":50', '"maxItems":39'],
  [notifications, '"generatedAt":{"type":"string"}', '"generatedAt":{"type":"boolean"}'],
  [notifications, '"truncated":{"type":"boolean"}', '"truncated":{"const":false}'],
  [boundary, "digits(s, 10)", "digits(s, 16)"],
  [model, '"title":title,"state":state', '"title":url,"state":state'],
  [model, '("MERGED", "merged")', '("MERGED", "closed")'],
  [model, 'let draft = v["isDraft"]', 'let draft = v["draft"]'],
  [panel, 'limit: "40"', 'limit: "51"'],
  [hook, "error.status === 409", "error.status === 412"],
  [hook, "payload.context[submitted.field] !== submitted.text", "false"],
]
for (const [file, before, after] of refused) {
  test("refuses native or consumer drift at " + before + " -> " + JSON.stringify(after), () => {
    assert.throws(render(file, before, after), /Activity (?:replies|Context)|serde/u)
  })
}
