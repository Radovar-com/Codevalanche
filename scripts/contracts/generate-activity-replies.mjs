import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { RUST_SOURCE, renderActivityContextTypes } from "./generate-activity-context-types.mjs"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { checkedPanel } from "./generate-panel-reads.mjs"
import { stripRustComments } from "./wire-constant-readers.mjs"

export const activityRepliesOutput = "app/studio/_components/codevalancheStudioActivityReplies.ts"
const compact = source => source.replace(/"(?:\\.|[^"\\])*"|\s+/gu, part => part.startsWith('"') ? part : "")
const json = JSON.stringify

function need(condition, label) {
  if (!condition) throw Error("Activity replies: " + label)
  return condition
}
function once(source, pattern, label) {
  const matches = [...source.matchAll(new RegExp(pattern.source, "gmu"))]
  need(matches.length === 1, label)
  return matches[0]
}
function fn(source, name) {
  return compact(once(source, new RegExp("^(?:pub(?:\\(crate\\))? )?fn " + name + "(?:<[^>]+>)?\\([\\s\\S]*?^\\}"), name)[0])
}
function requireParts(source, ...parts) {
  for (const part of parts) need(source.includes(part), part.slice(0, 80))
}
function positive(raw, label) {
  const value = Number(raw.replaceAll("_", ""))
  need(Number.isSafeInteger(value) && value > 0, label)
  return value
}
function choices(raw, label) {
  const values = JSON.parse("[" + raw + "]")
  need(values.length > 0 && values.length === new Set(values).size, label)
  return values
}

// Limited native grammar. Capture only literal limits and lists, preserving operators, units and wire keys.
function extract(source, label, pattern) {
  const escaped = compact(pattern).replace(/[.*+?^\x24{}()|[\]\\]/gu, "\\$&")
  const expression = escaped
    .replace(/@(\w+)/gu, "(?<$1>[1-9](?:_?[0-9])*)(?![0-9A-Za-z_])")
    .replace(/%(\w+)/gu, '(?<$1>"[a-z_]+"(?:,"[a-z_]+")*)')
  const groups = once(source, new RegExp(expression, "u"), label).groups
  return Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.startsWith('"') ? choices(v, k) : positive(v, k)]))
}
function verifyShapes(source) {
  renderActivityContextTypes(source)
  const shared = "id:String messageId:String"
  const suffix = "done:bool createdAt:String updatedAt:String available:bool"
  const marker = "startOffset:usize endOffset:usize excerpt:JsString label:JsString style:String color:String"
  const expected = {
    Recap: "status:String text:JsString sourceMessageId:Option<String> updatedAt:String",
    PinSnapshot: shared + " label:JsString " + suffix,
    MarkerSnapshot: shared + " " + marker + " " + suffix,
    Snapshot: "workspaceId:String conversationId:String accountId:String revision:u64 projectInstructions:JsString notes:JsString " +
      "recap:Recap pinnedMessages:Vec<PinSnapshot> markers:Vec<MarkerSnapshot> updatedAt:String",
  }
  for (const name of ["Pin", "Marker", ...Object.keys(expected)]) {
    once(source, new RegExp("^pub struct " + name + " \\{"), name)
  }
  for (const [name, shape] of Object.entries(expected)) {
    const fields = readSerdeStructFields(source, name, { context: "Activity replies", renderType: type => type })
    need(fields.map(pair => pair.join(":")).join(" ") === shape, "unsupported native fields in " + name)
  }
}

function contextPolicy(rust) {
  const source = rust(RUST_SOURCE)
  verifyShapes(source)
  const doc = fn(source, "validate")
  const bounds = extract(doc, "document limits", 'doc.revision > @revision || doc.accounts.len() > @accounts || !valid_date(&doc.updated_at){return Err(invalid());}' +
    'for a in &doc.accounts { if a.account_id.is_empty() || a.account_id.chars().count()>@accountId || a.project_instructions.code_points()>@instructions || a.conversations.len()>@conversations || !valid_date(&a.updated_at){return Err(invalid());}' +
    'for c in &a.conversations { if c.conversation_id.is_empty() || c.conversation_id.chars().count()>@conversationId || c.notes.code_points()>@notes || c.pinned_messages.len()>@pins || c.markers.len()>@markers || !valid_date(&c.updated_at) || !valid_date(&c.recap.updated_at){return Err(invalid());}' +
    'match c.recap.status.as_str(){"empty" if c.recap.text.is_empty() && c.recap.source_message_id.is_none()=>(),"ready" if !c.recap.text.is_empty() && c.recap.text.code_points()<=@recap && c.recap.source_message_id.as_ref().is_some_and(|s|!s.is_empty()&&s.chars().count()<=@sourceId)=>{()} _=>return Err(invalid()),}' +
    'for p in &c.pinned_messages { if p.id.is_empty()||p.id.chars().count()>@pinId||p.message_id.is_empty()||p.message_id.chars().count()>@pinMessage||p.label.is_empty()||p.label.code_points()>@pinLabel||!valid_date(&p.created_at)||!valid_date(&p.updated_at){return Err(invalid());}}' +
    'for m in &c.markers { if m.id.is_empty()||m.id.chars().count()>@markerId||m.message_id.is_empty()||m.message_id.chars().count()>@markerMessage||m.excerpt.is_empty()||m.excerpt.code_points()>@excerpt||m.label.is_empty()||m.label.code_points()>@markerLabel||m.end_offset==0||![%styles].contains(&m.style.as_str())||![%colors].contains(&m.color.as_str())||!valid_date(&m.created_at)||!valid_date(&m.updated_at){return Err(invalid());}}}}Ok(())}')
  const { revision, accounts, conversations, pins, markers, styles, colors, ...documentCodePoints } = bounds
  requireParts(doc, 'ifdoc.schema_version!=1||doc.workspace_id!=wid||doc.revision>')
  requireParts(fn(source, "valid_date"), "chrono::DateTime::parse_from_rfc3339(value).is_ok()")
  requireParts(fn(source, "snapshot"), "pin:p.clone(),available:messages.iter().any(|m|m.id==p.message_id)",
    "marker:mark.clone(),available:messages.iter().find(|m|m.id==mark.message_id).is_some_and(|m|{m.body.slice(mark.start_offset,mark.end_offset)==mark.excerpt})",
    "Snapshot{workspace_id:doc.workspace_id.clone(),conversation_id:cid.into(),account_id:account.into(),revision:doc.revision," +
      "project_instructions:a.map(|a|a.project_instructions.clone()).unwrap_or_default(),notes:c.map(|c|c.notes.clone()).unwrap_or_default()," +
      'recap:c.map(|c|c.recap.clone()).unwrap_or_else(||Recap{status:"empty".into(),text:JsString::default(),source_message_id:None,updated_at:doc.updated_at.clone(),}),pinned_messages,markers,updated_at:')
  const js = compact(rust("conversation-import/src/js_string"))
  requireParts(js, "structJsString(Vec<u16>);", "fnlen(&self)->usize{self.0.len()}", "fncode_points(&self)->usize{char::decode_utf16(self.0.iter().copied()).count()}")
  requireParts(fn(source, "load"), "validate(&doc,wid)?;Ok(doc)")
  requireParts(fn(source, "read"), 'authority(ctx,wid,cid,"workspace.read")?;letdoc=load(&root,wid)?;Ok(snapshot(&doc,&account,&cid,&messages::list(ctx,wid,&cid)?,))')
  const patch = fn(source, "mutate_raw")
  requireParts(patch, 'authority(ctx,wid,cid,"workspace.edit")?', "validate(&doc,wid)?;letmutbytes=", "Ok(snapshot(&doc,&account,&cid,&messages))")
  const parse = fn(source, "parse_mutation")
  const { text } = extract(parse, "edit units", 'Mutation::SetProjectInstructions{text}|Mutation::SetNotes{text}=>{if text.len()>@text{')
  const { label } = extract(fn(source, "label"), "label units", "else if v.len()>@label{")
  requireParts(fn(source, "bounded_id"), "ifid.is_empty()||id.encode_utf16().count()>max{")
  const { account } = extract(fn(source, "authority"), "account units", 'bounded_id(&ctx.projects.owner_id,"Account",@account)?;')
  const { message } = extract(patch, "message units", 'bounded_id(id,"Message",@message)?;')
  const { pin } = extract(patch, "pin units", 'bounded_id(&pin_id,"Pinned message",@pin)?;')
  const { marker } = extract(patch, "marker units", 'bounded_id(&marker_id,"Marker",@marker)?;')
  const edits = extract(patch, "revision increment", 'doc.revision=doc.revision.checked_add(@step).filter(|r|*r<=@max).ok_or_else(')
  need(edits.step === 1 && edits.max === revision && extract(patch, "revision cap", "if patch.expected_revision>@limit{").limit === revision, "revision disagreement")
  requireParts(patch, "Mutation::SetProjectInstructions{text}=>{iftext.len()>" + text + "{", "Mutation::SetNotes{text}=>{iftext.len()>" + text + "{",
    "a.project_instructions=text;", "c.notes=text;", "ifc.pinned_messages.len()>=" + pins + "{", "ifc.markers.len()>=" + markers + "{",
    "ifend_offset<=start_offset||end_offset>m.body.len(){", "letexcerpt=m.body.slice(start_offset,end_offset);")
  requireParts(parse, 'bounded_id(message_id,"Message",' + message + ')', 'bounded_id(pin_id,"Pinned message",' + pin + ')', 'bounded_id(marker_id,"Marker",' + marker + ')')
  for (const body of [parse, patch]) requireParts(body, "!" + json(styles) + ".contains(&style.as_str())||!" + json(colors) + ".contains(&color.as_str())")
  const { conflict } = extract(patch, "conflict", 'if doc.revision!=patch.expected_revision{return Err(Error::new(@conflict,"",')
  requireParts(patch, '.with_details(json!({"currentRevision":doc.revision})),);}')
  const { invalid } = extract(fn(source, "bad"), "invalid input", 'Error::new(@invalid,"",message)')
  const { corrupt } = extract(doc, "invalid document", 'Error::new(@corrupt,"activity_context_invalid",')
  const { missing } = extract(fn(source, "authority"), "missing conversation", 'return Err(Error::new(@missing,"","Activity context was not found."))')
  const http = compact(rust("conversations/src/conversation_http"))
  requireParts(http, 'fnmalformed(error:&str)->Result<Response>{Response::json(' + invalid + ',&json!({"ok":false,"error":error,"issues":[{"code":"invalid_json",')
  requireParts(http, '(RouteId::ActivityContext,"GET")=>{letsnapshot=activity_context::read(ctx,wid,&cid)?;wire::loaded(&snapshot)}',
    '(RouteId::ActivityContext,"PATCH")=>{ifbody.is_none(){returnmalformed("Invalid Activity context request.");}letsnapshot=activity_context::mutate_raw(ctx,wid,&cid,&context_input(input)?)?;wire::saved(&snapshot)}')
  requireParts(compact(rust("conversations/src/conversation_http/wire")),
    'read_context:ActivityContext"GET"200=>Context<\'_>', 'save_context:ActivityContext"PATCH"200=>Context<\'_>',
    'read_context(Context{context})', 'save_context(Context{context})', 'context:&\'aactivity_context::Snapshot=>"context"',
    'member(&mutmap,"ok",&Flag::<$ok>)?')
  requireParts(compact(rust("conversations/src/http")), 'fnfrom_error(error:Error)->Self{letmutvalue=serde_json::json!({"ok":false,"error":error.message});' +
    'if!error.code.is_empty(){value["errorCode"]=serde_json::Value::String(error.code);}ifletSome(details)=error.details{value["details"]=details;}Self::json(error.status,&value)')
  return { documentCodePoints, documentItems: { accounts, conversations, pins, markers }, mutationUtf16: { text, label, account, message, pin, marker },
    revision, step: edits.step, styles, colors, refusals: { invalid, missing, conflict, corrupt } }
}

function inboxPolicy(read) {
  const { inbox, unread } = checkedPanel(read)
  const page = inbox.limits
  const statuses = inbox.response.properties.items.items.properties.status.enum
  const [,, methodNotAllowed, failed] = inbox.errors
  need(methodNotAllowed === 405 && failed === 500 && unread.errors.includes(methodNotAllowed), "inbox refusal statuses")
  const { requestedItems } = extract(compact(read("app/studio/_components/CodevalancheStudioActivityInbox.tsx")), "requested page size", 'scope:"other-conversations",limit:"@requestedItems",')
  need(requestedItems >= page.minItems && requestedItems <= page.maxItems && page.defaultItems <= page.maxItems, "inbox request outside native range")
  return { ...page, requestedItems, statuses, refusals: { methodNotAllowed, failed } }
}

function reviewPolicy(rust) {
  const boundary = rust("workspace-github/src/boundary")
  requireParts(fn(boundary, "digits"), "!s.is_empty()&&s.len()<=max&&s.as_bytes()[0]!=b'0'&&s.bytes().all(|b|b.is_ascii_digit())")
  const { digits } = extract(fn(boundary, "number"), "PR number", 'raw.filter(|s|digits(s,@digits)).and_then(|s|s.parse().ok())')
  need(digits <= 15, "unsafe PR number")
  const model = rust("github/src/model")
  const summary = fn(model, "summary")
  requireParts(summary, 'letnumber=int(v,"number",at)?;lettitle=string(v,"title",at)?;letstate=mapped(string(v,"state",at)?,at,"state",&[',
    'letdraft=v["isDraft"].as_bool().ok_or_else(', 'Ok(json!({"number":number,"title":title,"state":state,"draft":draft,"url":url,"authorLogin":author,"headRefName":head,"baseRefName":base,"createdAtIso":created,"updatedAtIso":updated,"labels":labels}),)')
  const pairs = once(summary, /"state",&\[([^\]]+)\],\)\?;letdraft/u, "PR states")[1]
  const states = [...pairs.matchAll(/\("([A-Z]+)","([a-z]+)"\)/gu)].map(m => m[2])
  need(pairs === states.map(state => '("' + state.toUpperCase() + '","' + state + '")').join(",") &&
    json([...states].sort()) === '["closed","merged","open"]', "PR state mapping")
  requireParts(fn(model, "detail"), 'letmutout=summary(v,"")?;')
  need(!/out\["(?:number|title|draft|state)"\]/u.test(fn(model, "detail")), "PR summary override")
  requireParts(fn(rust("workspace-github/src/transport"), "get"), 'model::view_args(&json!(number))?)?;model::detail(&value)')
  const host = compact(rust("workspace-github/src/lib"))
  const refusals = extract(host, "PR refusal", 'Response::json(if e.code=="request_invalid"{@invalid}else{@unavailable},task_reply::refused(if e.code=="pull_request_unavailable"{"provider_failed"}else{&e.code}))')
  const taskReply = compact(rust("workspace-github/src/task_reply"))
  requireParts(taskReply, "#[derive(Serialize)]pubstructTaskRefused{pubok:bool,pubcode:String,}", "json!(TaskRefused{ok:false,code:code.into()})")
  requireParts(host, 'letmutdetail=transport::get(ctx,req,&root,number)?;let(comments,incomplete)=pull_request_comments::comments(ctx,req,&root,number);' +
    'detail["reviewComments"]=comments;ifincomplete{detail["reviewCommentsIncomplete"]=json!(true);}',
    'ife.code=="request_invalid"{400}else{422}', 'ife.code=="pull_request_unavailable"{"provider_failed"}else{&e.code}')
  return { digits, maxNumber: Number("9".repeat(digits)), states, refusals }
}

export function renderActivityReplies(read) {
  const rust = name => stripRustComments(read(name === RUST_SOURCE ? name : "desktop/native/rust/codevalanche-" + name + ".rs").replaceAll("\r", ""))
  const policy = { ...contextPolicy(rust), inbox: inboxPolicy(read), review: reviewPolicy(rust) }
  const client = compact(read("app/studio/_components/codevalancheStudioActivityContextClient.ts"))
  requireParts(client, 'status:"empty";text:"";sourceMessageId:null', 'status:"ready";text:string;sourceMessageId:string',
    'style:' + policy.styles.map(name => json(name)).join("|") + 'color:' + policy.colors.map(name => json(name)).join("|") + '}')
  const codes = Object.values(policy.refusals)
  need(codes.every(code => code >= 400 && code < 600) && new Set(codes).size === codes.length, "invalid refusal status")

  const hook = compact(read("app/studio/_components/useCodevalancheStudioActivityContext.ts"))
  requireParts(hook, "error.status===" + policy.refusals.conflict + "){awaitload()}", 'mutation.kind==="set_notes"?{field:"notes",text:mutation.text}',
    'mutation.kind==="set_project_instructions"?{field:"projectInstructions",text:mutation.text}', "submitted&&payload.context[submitted.field]!==submitted.text")
  // The readers are written once, in the Studio file. Only the limits block comes from the native declarations.
  const readers = read(activityRepliesOutput)
  const block = once(readers, /^const activityReplyPolicy = \{[\s\S]*?^\} as const$/u, "limits block")[0]
  return readers.replace(block, () => "const activityReplyPolicy = " + json(policy, null, 2) + " as const")
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const file = path => new URL("../../" + path, import.meta.url)
  const read = path => readFileSync(file(path), "utf8").replaceAll("\r", "")
  const rendered = renderActivityReplies(read)
  if (process.argv.includes("--check")) need(read(activityRepliesOutput) === rendered, "stale " + activityRepliesOutput)
  else writeFileSync(file(activityRepliesOutput), rendered)
}
