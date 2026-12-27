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
    rust.includes('Some("files")=>Ok(PickKind::Files),Some("folder")=>Ok(PickKind::Folder),_=>Err(Refusal(REQUEST_INVALID))') &&
    rust.includes("letkind=matchvalidate_request(&request)") &&
    declared.includes('CodevalancheDesktopHostAttachmentSelectionKind="files"|"folder"') &&
    declared.includes('request.kind==="files"||request.kind==="folder"'), "kind")
  need(
    declared.includes('["ok","canceled","files","skipped","truncated"]') &&
    declared.includes('["name","sizeBytes","contentBase64"]') && declared.includes('["name","reason"]') &&
    declared.includes("readonlysizeBytes?:number") && declared.includes("readonlysizeBytes:number") &&
    declared.includes("readonlycontentBase64:string") && declared.includes("readonlytruncated:boolean"), "result")
  const literals = name => Array.from(need(new RegExp("typeCodevalancheDesktopHostAttachmentSelection" + name + '=([|"_a-z]+)').exec(declared), name)[1].matchAll(/"([^"]+)"/gu), match => match[1])
  const errors = literals("Error"), reasons = literals("SkipReason")
  const accepts = selectionReplies.attachment_selection_pick
  need(errors.length && errors.every(error => accepts({ ok: false, error })), "errors")
  need(reasons.length && reasons.every(reason => accepts({ ok: true, canceled: false, files: [], truncated: false,
    skipped: [{ name: "fixture", reason, ...(reason === "unreadable" ? {} : { sizeBytes: 1 }) }] })), "reasons")
  for (const [name, values] of [["ERRORS", errors], ["SKIP_REASONS", reasons]]) {
    const contents = need(new RegExp("const" + name + ":ReadonlySet<string>=newSet\\(\\[([^\\]]+)\\]\\)").exec(declared), name)[1]
    need(same(values, JSON.parse("[" + contents.replace(/,$/u, "") + "]")), name)
  }
  return ["export const desktopAttachmentLimits = " + JSON.stringify({ files, bytes }) + " as const"]
}
