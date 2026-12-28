import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

// Studio posts to its workspace. The mirror GET alone goes through the agent endpoint.
// Keep the two upload requests distinct: only the workspace accepts removedAttachmentIds.
export function renderWorkspaceAttachments(read, ops) {
  const root = "desktop/native/rust/"
  const source = file => stripRustComments(read(root + file)).replace(/\s+/g, "")
  const routes = read(root + "codevalanche-conversations/src/routes.rs")
  const table = stripRustComments(routes).replace(/\s+/g, "")
  const http = source("codevalanche-conversations/src/conversation_http.rs")
  const asset = source("codevalanche-conversations/src/attachments/mod.rs")
  const bytes = /structAsset\{pubbytes:(Vec<u8>),/u.exec(asset)[1]
  const complete = Number(/enumAssetStatus\{Complete=(\d+),/u.exec(asset)?.[1])
  const phone = source("codevalanche-phone-bridge/src/policy.rs")
  const catalog = JSON.parse(read("desktop/bridge/browser/operations.json")).operations
  const get = catalog.find(op => op.operationId === "attachments.asset.read")
  const post = catalog.find(op => op.operationId === "attachments.upload")
  const mirror = ops["chatAttachments.read"]
  const service = source("codevalanche-agent-runtime/src/http/metadata/service.rs")
  const refuse = part => { throw Error("Workspace attachment mismatch: " + part) }
  const route = /Definition\{id:RouteId::ChatAttachments,path:"([^"]+)",methods:&\["GET","POST"\]\}/u.exec(table)
  if (!route || route[1].replace("[workspaceId]", "{workspaceId}") !== get?.path ||
      get.path !== post?.path || get.method !== "GET" || post.method !== "POST" ||
      !table.includes("RouteId::ChatAttachments=>CHAT_UPLOAD_BYTES,") ||
      readRustConstant(routes, "CHAT_UPLOAD_BYTES").value !== post.maxBodyBytes ||
      post.maxDecodedFileBytes !== ops["chatAttachments.upload"].policy.limits.file.value) refuse("route")
  const path = route[1].replace("[workspaceId]", ":param")
  const producedPath = /Definition\{id:RouteId::ProducedAttachments,path:"([^"]+)",methods:&\["GET"\]\}/u.exec(table)[1].replace("[workspaceId]", ":param")
  const produced = {
    query: readRustConstant(read(root + "codevalanche-conversations/src/conversation_http.rs"), "PRODUCED_PATH_QUERY").value,
    copy: readRustConstant(read(root + "codevalanche-projects/src/git/checkouts.rs"), "AGENT_COPY_QUERY").value,
  }
  const fields = Object.keys(post.payload)
  const selected = fields.map(key => JSON.stringify(key)).join(",")
  const upload = http.split('(RouteId::ChatAttachments,"POST")=>{')[1] ?? ""
  const created = Number(/Response::json\((\d+),&Uploaded\{ok:true,attachment\}\)/u.exec(upload)?.[1])
  const summary = asset.split("structUploadSummary{")[1]?.split("}")[0]
  if (!upload.startsWith('ifbody.is_none(){') ||
      !upload.includes("serde_json::from_str(&select(input,&[" + selected + ",],))?;") ||
      !upload.includes("structUploaded{ok:bool,attachment:attachments::UploadSummary,}letattachment=attachments::upload_summary(ctx,wid,&data)?;") ||
      created !== ops["chatAttachments.upload"].policy.response.status
      || summary !== "id:String,batch_id:String,file_name:String,mime_type:String,size_bytes:usize,kind:&'staticstr,"
      || !asset.includes('#[serde(rename_all="camelCase")]pub(crate)structUploadSummary{') ||
      fields.join() !== "batchId,fileName,mimeType,contentBase64,removedAttachmentIds" ||
      post.requiredPayload.join() !== fields.slice(0, -1).join() ||
      Object.values(post.payload).join() !== "string,string,string,string,array" ||
      post.dispatchMethod !== post.method || post.responseType !== "json") refuse("upload")
  const types = { String: "string", usize: "number", "&'staticstr": "string" }
  const stored = summary.slice(0, -1).split(",").map(field => {
    const [name, rust] = field.split(":")
    return name.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase()) + ": " + types[rust]
  })
  const rules = http.split("RouteId::ChatAttachments=>{rules(body,&[")[1]?.split("_=>(),")[0] ?? ""
  const limits = [...rules.matchAll(/txt\("(\w+)",1,(\d+|usize::MAX),false\)/gu)]
  const ids = /body.field\("removedAttachmentIds"\)\{array_items\(&ids,"removedAttachmentIds",0,(\d+),Some\(\(1,(\d+)\)\),&mutissues,\);/u.exec(rules)
  if (!ids || limits.map(field => field[1]).join() !== post.requiredPayload.join() ||
      limits[3][2] !== "usize::MAX") refuse("fields")
  const [batchId, fileName, mimeType] = limits.slice(0, 3).map(field => Number(field[2]))
  const [removals, removal] = ids.slice(1).map(Number)
  if (![batchId, fileName, mimeType, removals, removal].every(n => Number.isSafeInteger(n) && n > 0)) refuse("bounds")
  if (batchId !== ops["chatAttachments.upload"].policy.limits.batchId.value) refuse("batch")
  if (!http.includes('(RouteId::ChatAttachments,"GET")=>{letid=request.query.get("attachmentId")') ||
      !service.includes("MetadataResponse{status:200,headers,body:bytes,}") ||
      !service.includes("Ok(row)=>upload::created(&row)") || ops["chatAttachments.upload"].policy.response.status !== 201 ||
      !http.includes('asset(attachments::read(ctx,wid,id,request.header("sec-fetch-dest"),)?)') ||
      !http.includes("fnasset(asset:attachments::Asset)->Result<Response>{Ok(Response{status:attachments::AssetStatus::Completeasu16,headers:asset.headers,body:asset.bytes,})}") ||
      complete !== mirror.policy.response.status || get.query.join() !== "attachmentId" || get.responseType !== "bytes" ||
      get.dispatchMethod !== mirror.method || get.dispatchPath !== "/mirror/attachments/{workspaceId}/{attachmentId}" ||
      !phone.includes('["mirror","attachments",workspace,attachment]=>Some(Params{workspace_id:Some((*workspace).to_owned()),attachment_id:Some((*attachment).to_owned()),') ||
      !phone.includes('format!("' + mirror.path + '?workspaceId={}&attachmentId={}",encode_component(p.workspace_id.as_deref().unwrap_or("")),encode_component(p.attachment_id.as_deref().unwrap_or(""))')) refuse("mirror")
  return [
    "// Generated by scripts/contracts/generate-message-contract.mjs.",
    'import { attachmentFailure, attachmentPolicy, readWorkspaceAttachment } from "./codevalancheChatAttachments.ts"',
    'import type { AgentScreenData } from "./codevalancheAgentScreen.ts"',
    'import { agentMessageRoutes } from "../generated/contracts/agent-message/index.ts"',
    'import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"',
    "",
    "const attachmentsPath = (workspaceId: string) => codevalancheRoutePath(" + JSON.stringify(path) + ", workspaceId)",
    "export const producedAttachmentPath = (workspaceId: string) => codevalancheRoutePath(" + JSON.stringify(producedPath) + ", workspaceId)",
    "const produced = " + JSON.stringify(produced) + " as const",
    "type AssetBytes = " + ({ "Vec<u8>": "Uint8Array" })[bytes],
    "const workspaceRead = " + JSON.stringify({ query: get.query[0], status: complete }) + " as const",
    "const bounds = " + JSON.stringify({ fileName, mimeType, removals, removal }) + " as const",
    "export const workspaceUpload = " + JSON.stringify({
      method: post.method, fields, operationId: post.operationId, dispatchPath: post.dispatchPath, maxBodyBytes: post.maxBodyBytes,
    }, null, 2) + " as const",
    "type Upload = { " + fields.map(key => post.payload[key] === "array" ? key + "?: readonly string[]" : key + ": string").join("; ") + " }",
    "type StoredAttachment = { " + stored.join("; ") + " }",
    CLIENT,
  ].join("\n")
}

const CLIENT = String.raw`
type PreparedUpload = Omit<Upload, "batchId" | "removedAttachmentIds"> & { kind: string; sizeBytes: number }
type UploadReceipt = Awaited<ReturnType<typeof readWorkspaceAttachment>> & ({ ok: false } | { ok: true; attachment: StoredAttachment })

export async function uploadWorkspaceAttachment(send: typeof fetch, workspaceId: string, batchId: string,
  prepared: PreparedUpload, removedAttachmentIds?: readonly string[]): Promise<UploadReceipt> {
  const { fileName, mimeType, contentBase64, sizeBytes } = prepared
  const limits = attachmentPolicy.upload.limits
  if (!workspaceId || !/^[a-zA-Z0-9_-]+$/u.test(batchId) || batchId.length > limits.batchId.value ||
      !fileName || fileName.length > bounds.fileName || !mimeType || mimeType.length > bounds.mimeType ||
      !contentBase64 || sizeBytes < 1 || sizeBytes > limits.file.value || !Number.isSafeInteger(sizeBytes) ||
      (removedAttachmentIds && (removedAttachmentIds.length > bounds.removals ||
        removedAttachmentIds.some(id => !id || id.length > bounds.removal)))) return { ok: false, kind: "invalid" }
  const body: Upload = { batchId, fileName, mimeType, contentBase64, ...(removedAttachmentIds ? { removedAttachmentIds } : {}) }
  const response = await send.call(globalThis, attachmentsPath(workspaceId), {
    method: workspaceUpload.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })
  return readWorkspaceAttachment(response, batchId, prepared)
}

export function workspaceAttachmentUrl(workspaceId: string, attachmentId: string) {
  return attachmentsPath(workspaceId) + "?" + workspaceRead.query + "=" + encodeURIComponent(attachmentId)
}

export function producedAttachmentUrl(workspaceId: string, sourcePath: string,
  version?: { modifiedAt: string | null; agentConversationId?: string | undefined }) {
  const base = producedAttachmentPath(workspaceId)
  if (!version) return base + "?" + produced.query + "=" + encodeURIComponent(sourcePath)
  const query = new URLSearchParams({ [produced.query]: sourcePath, v: version.modifiedAt ?? "",
    ...(version.agentConversationId ? { [produced.copy]: version.agentConversationId } : {}) })
  return base + "?" + query.toString()
}

export function mirrorAttachment(workspaceId: string, attachmentId: string) {
  return { method: agentMessageRoutes["chatAttachments.read"].method,
    path: "/mirror/attachments/" + encodeURIComponent(workspaceId) + "/" + encodeURIComponent(attachmentId) }
}

export function completeAttachment(status: number, headers: Headers, body: unknown): body is AssetBytes & AgentScreenData<"chatAttachments.read"> {
  const length = headers.get("Content-Length")
  return status === workspaceRead.status && body instanceof Uint8Array && body.byteLength <= attachmentPolicy.read.limits.file.value &&
    (length === null || length === String(body.byteLength))
}

export async function readWorkspacePaste(send: typeof fetch, workspaceId: string, attachmentId: string, expectedBytes: number) {
  const response = await send.call(globalThis, workspaceAttachmentUrl(workspaceId, attachmentId), {
    method: agentMessageRoutes["chatAttachments.read"].method, cache: "no-store",
  })
  const mime = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase()
  if (!response.ok) return attachmentFailure(response.status, mime === "application/json" ? await response.json().catch(() => null) : null)
  const invalid = { ok: false, kind: "invalid" } as const
  if (response.status !== workspaceRead.status || (mime && mime !== "text/plain" && mime !== "text/markdown")) return invalid
  try {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) return invalid
    if (!completeAttachment(response.status, response.headers, bytes)) return invalid
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) } as const
  } catch {
    return invalid
  }
}
`
