// The raw host schema is also imported by the generator. Supply limits from
// the client to keep the schema usable before the generated module exists.
import { selectionLimits, selectionReplies } from "../../lib/generated/contracts/desktop-host/selection.ts"
import { stripRustComments } from "./wire-constant-readers.mjs"

function need(value, context) {
  if (!value) throw Error("Desktop attachment: " + context)
  return value
}
const compact = input => input.replace(/"(?:\\.|[^"\\])*"|\s+/gu, part => part.startsWith('"') ? part : "")
const same = (values, other) => JSON.stringify([...values].sort()) === JSON.stringify([...other].sort())

/** @param {{ files: number, bytes: number }} [limits] */
export function desktopAttachmentContract(read, bridge, limits = selectionLimits) {
  const source = stripRustComments(read("desktop/src-tauri/src/commands/attachment_selection.rs")).split("#[cfg(test)]")[0]
  const rust = compact(source)
  const schema = read("lib/desktop/host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts")
  const declared = compact(schema)
  const { files, bytes } = limits
  need([files, bytes].every(value => Number.isSafeInteger(value) && value > 0) &&
    rust.includes('iffiles.len()>=MAX_FILES{') &&
    rust.includes('ifmetadata.len()>MAX_FILE_BYTES{'), "limits")
  need(rust.includes('WIRED_COMMANDS:&[(&str,&str)]=&[("attachment_selection_pick","attachmentSelection.pick")];') &&
    compact(bridge).includes("constcall=(command,request)=>core.invoke(command,{request:request===undefined?null:request})") &&
    compact(bridge).includes("attachmentSelection:{pick:(kind)=>call('attachment_selection_pick',{kind}),}") &&
    declared.includes('"attachmentSelection.pick":Object.freeze(["CodevalancheDesktopHostAttachmentSelectionRequest","CodevalancheDesktopHostAttachmentSelectionResult",])'),
    "binding")
  need(rust.includes('exact_object(request,&["kind"],&[],REQUEST_INVALID)?;') &&
    rust.includes("letkind=matchvalidate_request(&request)"), "request")
  const variants = need(/enumPickKind\{((?:\w+,)+)\}/u.exec(rust), "kinds")[1].split(",").filter(Boolean)
  const arms = need(/matchobject\.get\("kind"\)\.and_then\(Value::as_str\)\{((?:Some\("\w+"\)=>Ok\(PickKind::\w+\),)+)_=>Err\(Refusal\(REQUEST_INVALID\)\),?\}/u.exec(rust), "kind")[1]
  const kinds = [...arms.matchAll(/Some\("(\w+)"\)=>Ok\(PickKind::(\w+)\)/gu)]
  need(same(kinds.map(row => row[2]), variants) &&
    declared.includes("request!==null&&(" + kinds.map(row => 'request.kind==="' + row[1] + '"').join("||") + ")"), "kind")
  need(
    declared.includes('["ok","canceled","files","skipped","truncated"]') &&
    declared.includes('["name","sizeBytes","contentBase64"]') && declared.includes('["name","reason"]') && declared.includes('["name","reason","sizeBytes"]'), "result")
  // The type check holds each of these records to every member of the generated reply.
  const members = name => [...need(new RegExp("const" + name + ":Readonly<Record<[^=]+,true>>=\\{((?:\\w+:true,)+)\\}").exec(declared), name)[1]
    .matchAll(/(\w+):true/gu)].map(match => match[1])
  const errors = members("ERRORS"), reasons = members("SKIP_REASONS")
  const accepts = selectionReplies.attachment_selection_pick
  need(errors.length && errors.every(error => accepts({ ok: false, error })), "errors")
  need(reasons.length && reasons.every(reason => accepts({ ok: true, canceled: false, files: [], truncated: false,
    skipped: [{ name: "fixture", reason, ...(reason === "unreadable" ? {} : { sizeBytes: 1 }) }] })), "reasons")
  return [
    "export const desktopAttachmentLimits = " + JSON.stringify({ files, bytes }) + " as const",
    "export type AttachmentPickRequest = { readonly kind: " + kinds.map(row => JSON.stringify(row[1])).join(" | ") + " }",
  ]
}
