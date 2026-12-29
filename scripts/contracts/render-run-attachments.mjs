import { readNativeReply } from "./native-replies.mjs"
import { isDeepStrictEqual } from "node:util"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const desktop = "desktop/native/rust/codevalanche-agent-runtime/src/http/metadata/"
const workspace = "desktop/native/rust/codevalanche-conversations/src/attachments/mod.rs"

// The phone GET has two success channels on the same status. Keep these
// details in the local policy so revision-2 windows retain their wire hash.
function checkAttachmentOwners(read, lookup, upload) {
  const compact = file => stripRustComments(read(desktop + file))
    .replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : "")
  const [errors, service = ""] = compact("service.rs").split("pubfnhandle_attachment(")
  const [get, post = ""] = service.split('ifrequest.method!="POST"')
  const store = compact("attachments.rs").split("pubfnupload(")[1]?.split("pub(super)fnvalidate_index")[0] ?? ""
  const parser = compact("route_input.rs")
  const unsupported = part => { throw Error("Unsupported attachment owner: " + part) }
  const limits = lookup.policy.limits
  const send = upload.policy
  if (!errors.includes("upload::coded(status,error.code,&error.message)") ||
      !errors.includes("upload::refused(500,&error.message)") ||
      !errors.includes("read::coded(status,error.code,&error.message)") ||
      !errors.includes("read::refused(500,attachments::READ_FAILED)") ||
      !get.includes("Err(e)=>attachment_error(e,false)") ||
      !post.includes("Err(e)=>attachment_error(e,true)")) unsupported("refusals")
  if (!parser.includes("trim:false,min:None,max:None,optional:false,nullish:false,") ||
      !parser.includes("fnnullish(self)->Self{Self{optional:true,nullish:true,..self}") ||
      !parser.includes("trim:true,min:Some(1),max:Some(max),..Self::required(key)") ||
      !parser.includes("letlength=codevalanche_ai_connections::zod_len(text);") ||
      !parser.includes("lettext=iffield.trim{js_trim(text)}else{text};") ||
      !parser.includes("ifabsent||(field.nullish&&raw.is_some_and(Value::is_null))") ||
      !parser.includes('json!({"ok":false,"error":error,"issues":issues})')) unsupported("string parser")
  if (!get.includes('ifrequest.method=="GET"') ||
      !get.includes('forkeyin["workspaceId","attachmentId"]{ifletSome(value)=request.query.get(key)') ||
      !get.includes('letfield=|key|StringField{trim:true,max:Some(attachments::IDENTIFIER_MAX),..StringField::required(key).optional()}') ||
      !get.includes('parse_strings(&Value::Object(query),&[field("workspaceId"),field("attachmentId")],false,)') ||
      !get.includes('letwid=parsed[0].as_deref().unwrap_or("");letaid=parsed[1].as_deref().unwrap_or("");') ||
      !get.includes('ifwid.is_empty()||aid.is_empty(){') ||
      limits.identifier.value !== send.limits.workspaceId.value ||
      !isDeepStrictEqual(lookup.policy.query, ["workspaceId", "attachmentId"]) ||
      !isDeepStrictEqual(lookup.policy.request, { source: "query", trim: true, optional: true, empty: "limits", pair: "bytes" })) {
    unsupported("GET query")
  }
  if (!get.includes('ifwid.is_empty()&&aid.is_empty(){') ||
      !get.includes("MetadataResponse{status:200,headers,body:bytes,}") ||
      !isDeepStrictEqual(lookup.policy.response, { status: 200, limits: { maxBytes: limits.file.value, maxCount: limits.count.value },
        asset: "bytes", refusal: ["ok", "error"] })) unsupported("GET channels")
  const fields = [...post.matchAll(/StringField::trimmed\("(\w+)",attachments::(\w+)\)/gu)]
  const raw = /StringField\{min:Some\(1\),\.\.StringField::required\("(\w+)"\)\}/u.exec(post)?.[1]
  if (fields.map(field => field[2]).join() !== "ROOT_MAX,IDENTIFIER_MAX,FILE_NAME_MAX,MIME_MAX,IDENTIFIER_MAX" ||
      !post.includes('parse_strings(&body,&[' + fields.slice(0, 4).map(field => field[0]).join(",") +
        ',StringField{min:Some(1),..StringField::required("contentBase64")},' + fields[4][0] + '.nullish().optional(),],false,)') ||
      !post.includes('let(root,batch,name,mime,content)=(field(0),field(1),field(2),field(3),field(4));') ||
      !post.includes('letnamed=parsed[5].as_deref()') ||
      !post.includes('Err(issues)=>returnupload::invalid_fields(issues)') ||
      !post.includes('upload_result(attachments::upload(&ctx.projects,&metadata,id,batch,name,mime,content,&NativeAttachmentIntegrity,)') ||
      !store.includes('batch.is_empty()||batch.len()>BATCH_BYTES||!batch.bytes().all(') ||
      !isDeepStrictEqual(send.request, { source: "json", trimmed: fields.slice(0, 4).map(field => field[1]),
        raw: [raw], optionalNullish: [fields[4][1]], batchInputMax: send.limits.workspaceId.value, allowUnknown: true })) {
    unsupported("POST fields")
  }
  const constants = read(desktop + "attachments.rs")
  if (readRustConstant(constants, "MISSING_FIELDS").value !== send.errors[0]) unsupported("POST error")
  for (const [key, name] of [["ATTACHMENT_BYTES", "file"], ["BATCH_COUNT", "count"],
    ["BATCH_BYTES", "batchId"], ["FILE_NAME_UTF16", "storedName"]]) {
    if (readRustConstant(constants, key).value !== send.limits[name].value) unsupported("POST limits")
  }
  for (const [, name, key] of fields) {
    const expected = name === "batchId" ? send.request.batchInputMax : send.limits[name]?.value
    if (expected !== readRustConstant(constants, key).value) unsupported("POST limits")
  }
  const kinds = /letkind=ifitem\.mime_type\.starts_with\("image\/"\)&&!item\.mime_type\.contains\("svg"\)\{"(\w+)"\}else\{"(\w+)"\}/u.exec(store)
  if (!post.includes('Ok(row)=>upload::created(&row)') ||
      !store.includes('forkeyinSUMMARY{summary.insert(key.into(),row[key].clone());}Ok(serde_json::Value::Object(summary))') ||
      !store.includes('"id":id,"batchId":batch,"runId":null,"fileName":item.file_name,"mimeType":item.mime_type,"sizeBytes":item.bytes.len()') ||
      !store.includes('"kind":kind,') || !kinds ||
      !isDeepStrictEqual(send.response, { status: 201, attachment: send.summary, kinds: kinds.slice(1), refusal: ["ok", "error"] })) {
    unsupported("POST summary")
  }
}

export function attachmentsOperations(read) {
  const lookup = readNativeReply(read, "chatAttachments.read")
  const upload = readNativeReply(read, "chatAttachments.upload")
  checkAttachmentOwners(read, lookup, upload)
  const project = read(workspace)
  const local = key => readRustConstant(project, key).value
  const stored = stripRustComments(project).split("struct UploadSummary {")[1]?.split("}")[0]
    .split(",").filter(field => field.trim()).map(field => field.split(":")[0].trim()
      .replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase()))
  const { limits, summary } = upload.policy
  if (local("MAX_BYTES") !== limits.file.value || local("MAX_COUNT") !== limits.count.value ||
      local("BATCH_BYTES") !== limits.batchId.value || local("FILE_NAME_UTF16") !== limits.storedName.value ||
      stored?.join() !== summary.join()) throw Error("Attachment owners disagree")
  const shape = JSON.parse(read("contracts/workspace_route_shapes/agent.json"))["POST " + upload.path]
  if (shape?.status !== 201 || shape.body?.ok !== "boolean" ||
      Object.keys(shape.body?.attachment ?? {}).sort().join() !== summary.slice().sort().join() ||
      !summary.every(key => shape.body.attachment[key] === (key === "sizeBytes" ? "number" : "string"))) {
    throw Error("Unexpected attachment summary")
  }
  return { "chatAttachments.read": lookup, "chatAttachments.upload": upload }
}

const limit = (item, unit) => item?.unit === unit && Number.isSafeInteger(item.value) && item.value > 0
const valid = policy => policy.deadlines.engine?.unit === "ms" && policy.deadlines.engine.value === null &&
  limit(policy.limits.file, "bytes") && limit(policy.limits.count, "files") && policy.errors.every(code => typeof code === "string" && code)

export function renderChatAttachments(ops) {
  const lookup = ops["chatAttachments.read"]
  const send = ops["chatAttachments.upload"]
  const read = lookup.policy
  const upload = send.policy
  const { limits } = upload
  if (lookup.method !== "GET" || send.method !== "POST" || lookup.path !== send.path ||
      !valid(read) || !valid(upload) || read.limits.file.value !== limits.file.value ||
      read.limits.count.value !== limits.count.value || read.channels.join() !== "limits,bytes" ||
      read.query.join() !== "workspaceId,attachmentId" || !limit(read.limits.identifier, "unicodeScalars") ||
      read.errors.length !== 2 || upload.errors.length !== 3 ||
      !["workspaceRoot", "workspaceId", "fileName", "mimeType"].every(key => limit(limits[key], "unicodeScalars")) ||
      !limit(limits.storedName, "utf16") || !limit(limits.batchId, "asciiBytes") ||
      upload.summary.join() !== "id,batchId,fileName,mimeType,sizeBytes,kind") {
    throw Error("Unsupported attachments operation declaration")
  }
  return [
    "// Generated by scripts/contracts/generate-message-contract.mjs.",
    'import type { ApplicationErrorInfo } from "../errors/applicationError.ts"',
    'import type { AgentScreenData } from "./codevalancheAgentScreen.ts"',
    "",
    "export const attachmentPolicy = " + JSON.stringify({ read, upload }, null, 2) + " as const",
    CLIENT,
  ].join("\n")
}

const CLIENT = String.raw`

type UploadPolicy = typeof attachmentPolicy.upload
type Attachment = Pick<AgentScreenData<"chatAttachments.upload">["attachment"], UploadPolicy["response"]["attachment"][number]>
  & { kind: UploadPolicy["response"]["kinds"][number] }
type AttachmentFailure = { ok: false; kind: "refused" | "invalid" | "unavailable"; code?: string; error?: string; errorInfo?: ApplicationErrorInfo }

export function attachmentFailure(status: number | undefined, value: unknown): AttachmentFailure {
  if (status === 405 || status === 501) return { ok: false, kind: "unavailable" }
  if (!record(value) || !status || status < 400 || ("ok" in value && value.ok !== false) ||
      "attachment" in value || "id" in value || typeof value.error !== "string" || !value.error) return { ok: false, kind: "invalid" }
  const code = value.code ?? value.error
  const missing = status === 404 && (code === "route_not_found" || code === "engine_route_not_found")
  return { ok: false, kind: missing ? "unavailable" : "refused", error: value.error,
    ...(typeof value.code === "string" ? { code: value.code } : {}), ...(limitInfo(value.errorInfo) ? { errorInfo: value.errorInfo } : {}) }
}
type UploadResult = { ok: true; attachment: Attachment } | AttachmentFailure

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value)
}

function limitInfo(value: unknown): value is ApplicationErrorInfo {
  return record(value) && value.area === "limits" && typeof value.retryable === "boolean" &&
    typeof value.code === "string" && (value.messageKey === "errors.limits.exceeded" || value.messageKey === "errors.limits.failed")
}

// Only the stored summary is shared. The project route also accepts removals and old replies without an ok field.
export async function readWorkspaceAttachment(response: Pick<Response, "ok" | "json"> & { status?: number }, batch: string,
  prepared: { kind: string; mimeType: string; fileName: string; sizeBytes?: number }): Promise<UploadResult> {
  const value: unknown = await response.json().catch(() => null)
  if (!record(value)) return attachmentFailure(response.status, value)
  // HTTP 200 and a missing ok flag are possible on older workspace transports.
  if (!response.ok || (response.status !== undefined && response.status !== attachmentPolicy.upload.response.status && response.status !== 200) ||
      ("ok" in value && value.ok !== true) || "error" in value || "code" in value || "errorInfo" in value || "delivery" in value) {
    return attachmentFailure(response.status, value)
  }
  const row = value.attachment
  if (!record(row)) return { ok: false, kind: "invalid" }
  const { id, batchId, fileName, mimeType, sizeBytes, kind } = row
  const { limits } = attachmentPolicy.upload
  const storedName = prepared.fileName.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "").replaceAll("\\", "/")
    .split("/").at(-1)!.slice(0, limits.storedName.value).replace(/[\uD800-\uDFFF]/gu, "\ufffd")
  if (typeof id !== "string" || !id.trim() || id.trim() !== id ||
      typeof batchId !== "string" || batchId !== batch || !/^[a-zA-Z0-9_-]+$/u.test(batchId) ||
      batchId.length > limits.batchId.value || typeof fileName !== "string" || !fileName.trim() ||
      fileName !== storedName || typeof mimeType !== "string" || !mimeType ||
      mimeType !== prepared.mimeType.split(";")[0]!.trim().toLowerCase() ||
      typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > limits.file.value ||
      (prepared.sizeBytes !== undefined && sizeBytes !== prepared.sizeBytes) ||
      (kind !== "image" && kind !== "document") || kind !== prepared.kind) return { ok: false, kind: "invalid" }
  return { ok: true, attachment: { id, batchId, fileName, mimeType, sizeBytes, kind } }
}
`

// The project image endpoint is a raw upload. Its receipt is not a chat batch summary.
export function renderVisualUpload(read) {
  const root = "desktop/native/rust/codevalanche-conversations/src/"
  const source = file => stripRustComments(read(root + file)).replace(/\s+/g, "")
  const routes = source("routes.rs")
  const owner = source("attachments/generated.rs")
  const query = readRustConstant(read(root + "conversation_http.rs"), "GENERATED_IMAGE_QUERY").value
  const idLength = readRustConstant(read(root + "attachments/generated.rs"), "IMAGE_ID_LENGTH").value
  const unsupported = part => { throw Error("Unsupported visual upload " + part) }
  const route = /Definition\{id:RouteId::GeneratedAttachments,path:"([^"]+)",methods:&\["GET","POST"\]\}/.exec(routes)
  if (!route || !route[1].includes("[workspaceId]") ||
      !source("conversation_http.rs").includes('(RouteId::GeneratedAttachments,"POST")=>attachments::pick(ctx,wid,request),') ||
      !source("attachments/mod.rs").includes("pubusegenerated::{pick,")) unsupported("route")
  const path = route[1].replace("[workspaceId]", ":param")
  const maxBytes = readRustConstant(read(root + "routes.rs"), "GENERATED_UPLOAD_BYTES").value
  const [, ok, id] = /enumPickReply\{Saved\{ok:(bool),id:(String)\}/u.exec(owner) ?? []
  const types = { bool: "boolean", String: "string" }
  const saved = /Ok\(id\)=>Response::json\((\d+),&PickReply::Saved\{ok:true,id\}\)\.map\(Response::no_store\)/u.exec(owner)
  const pick = owner.split("pubfnpick(")[1]?.split("pubfnstore_uploaded(")[0]
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !pick?.includes("n>GENERATED_UPLOAD_BYTESasf64)||request.body.len()>GENERATED_UPLOAD_BYTES") ||
      !pick.includes("ifrequest.body.is_empty()") || !pick.includes("matchstore_uploaded(&root,request.body)") ||
      !saved || !pick.includes(saved[0]) ||
      !owner.includes("#[serde(untagged)]enumPickReply{Saved{ok:bool,id:String},Rejected{ok:bool},Failed{ok:bool,reason:&'staticstr},}") ||
      !pick.includes('Err(reason)=>Response::json(400,&PickReply::Failed{ok:false,reason})') ||
      !pick.includes('Response::json(413,&PickReply::Rejected{ok:false})') ||
      !pick.includes('Response::json(400,&PickReply::Rejected{ok:false})')) unsupported("receipt")
  const sniff = owner.split("fnsniff(")[1]?.split("fnensure(")[0]
  const mimeTypes = [...sniff.matchAll(/Some\(\("(image\/[a-z]+)","[a-z]+"\)\)/g)].map(match => match[1])
  if (!mimeTypes.length || new Set(mimeTypes).size !== mimeTypes.length || sniff.split("Some((").length !== mimeTypes.length + 1 ||
      !owner.includes('let(_,ext)=sniff(bytes).ok_or("unsupported_type")?;keep(root,bytes,ext)')) unsupported("image types")
  if (!owner.includes('letid=format!("{:x}",Sha256::digest(bytes));') ||
      idLength !== 64 || !owner.includes("ifid.len()!=IMAGE_ID_LENGTH||!id.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))")) unsupported("image identifier")
  return [
    "// Generated by scripts/contracts/generate-message-contract.mjs.",
    "import { attachmentFailure } from \"./codevalancheChatAttachments.ts\"",
    'import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"',
    "",
    "export const visualUpload = " + JSON.stringify({ maxBytes, mimeTypes, status: Number(saved[1]) }, null, 2) + " as const",
    "",
    "export function visualImagePath(workspaceId: string, id?: string) {",
    "  const path = codevalancheRoutePath(" + JSON.stringify(path) + ", workspaceId)",
    "  return id === undefined ? path : path + " + JSON.stringify("?" + query + "=") + " + id",
    "}",
    "",
    "export function isVisualImageId(value: unknown): value is string {",
    '  return typeof value === "string" && /^[a-f0-9]{' + idLength + '}$/u.test(value)',
    "}",
    "",
    "type PickSaved = { ok: " + (types[ok] === "boolean" ? "true" : types[ok]) + "; id: " + types[id] + " }",
    "",
    "export async function uploadStudioVisual(workspaceId: string, file: File, signal: AbortSignal,",
    "  send: (url: string, init: RequestInit) => Promise<Response>): Promise<PickSaved | ReturnType<typeof attachmentFailure> | { ok: false; kind: \"canceled\" }> {",
    "  const canceled = { ok: false, kind: \"canceled\" } as const",
    "  const invalid = { ok: false, kind: \"invalid\" } as const",
    "  if (signal.aborted) return canceled",
    "  if (!visualUpload.mimeTypes.some(type => type === file.type) ||",
    "      !Number.isSafeInteger(file.size) || file.size < 1 || file.size > visualUpload.maxBytes) return invalid",
    "  const response = await send(visualImagePath(workspaceId), {",
    "    method: \"POST\", headers: { \"Content-Type\": file.type }, body: file, signal,",
    "  })",
    "  const body: unknown = await response.json().catch(() => null)",
    "  if (signal.aborted) return canceled",
    "  if (!body || typeof body !== \"object\" || Array.isArray(body)) return attachmentFailure(response.status, body)",
    "  if (!response.ok) {",
    "    if ((response.status === 400 || response.status === 413) && \"ok\" in body && body.ok === false &&",
    "        !(\"id\" in body || \"error\" in body || \"errorInfo\" in body || \"code\" in body)) {",
    "      if (!(\"reason\" in body)) return { ok: false, kind: \"refused\" }",
    "      if (response.status !== 400 || typeof body.reason !== \"string\") return invalid",
    "      return { ok: false, kind: \"refused\", error: body.reason }",
    "    }",
    "    return attachmentFailure(response.status, body)",
    "  }",
    "  if (response.status !== visualUpload.status || !(\"ok\" in body) || body.ok !== true ||",
    "      !(\"id\" in body) || !isVisualImageId(body.id) ||",
    "      \"reason\" in body || \"error\" in body || \"errorInfo\" in body || \"code\" in body) return invalid",
    "  // On clients with Web Crypto, also reject a well-formed receipt for a different file.",
    "  if (globalThis.crypto?.subtle) {",
    "    const digest = await globalThis.crypto.subtle.digest(\"SHA-256\", await file.arrayBuffer())",
    "    if (Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, \"0\")).join(\"\") !== body.id) return invalid",
    "  }",
    "  return signal.aborted ? canceled : { ok: true, id: body.id }",
    "}",
    "",
  ].join("\n")
}
