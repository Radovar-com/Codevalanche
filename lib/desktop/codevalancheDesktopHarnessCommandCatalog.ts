import { findCodevalancheHarness, type CodevalancheHarnessId } from "../ai/codevalancheHarnessRegistry.ts"
import type { CodevalancheDesktopHarnessCommand, CodevalancheHarnessCommandUiTarget } from "./codevalancheDesktopHarnessCommandsClient.ts"
export const CODEVALANCHE_CODEX_COMMAND_CATALOG_VERSION = "0.179.0"
// Exact visible, non-debug enum order from the pinned source; no newer TUI commands.
// One exception: /goal. Codex has thread/goal methods, but no adapter here calls
// them, and an entry that cannot run must not switch off Codevalanche's own /goal
// (R3 FB2, 10 Oct 2026). /mcp opens Codevalanche Settings and is labelled as ours.
const CODEX_NAMES = "model presets daybreak ide permissions keymap vim setup-default-sandbox experimental approve memories skills import hooks review rename new archive delete resume fork worktree app init compact config recap plan voice persistent agents dot side btw copy export raw tui diff mention status daemon rc warnings cd pwd usage debug-config title statusline theme pets mcp apps plugins logout quit exit ps stop clear subagents".split(" ")
const UI: Partial<Record<string, CodevalancheHarnessCommandUiTarget>> = { model:"model",permissions:"permissions",rename:"rename",new:"new-task",clear:"new-task",archive:"archive",resume:"history",fork:"fork",worktree:"worktree",voice:"voice",copy:"copy",export:"export",diff:"diff",pwd:"cwd",usage:"usage",mcp:"settings",apps:"apps",plugins:"plugins",logout:"logout" }
export function listCodevalancheCodexPinnedCommands(): CodevalancheDesktopHarnessCommand[] {
  return CODEX_NAMES.map(name=>({name,description:UI[name]?`Open ${UI[name]}`:null,provenance:"codex-pinned",delivery:name==="compact"?{kind:"native"}:UI[name]?{kind:"ui",target:UI[name]!}:{kind:"unsupported",reason:name==="review"?"native-control-adapter-unavailable":"native-tui-only"}}))
}
export const CODEVALANCHE_HARNESS_COMMAND_ADAPTERS = {
  codex:"codex-pinned", "claude-code":"claude-native", "gemini-cli":"local-only",
  "deepseek-harness":"local-only", zcode:"local-only", grok:"local-only", acp:"local-only", opencode:"local-only", pi:"local-only", muse:"local-only",
} as const satisfies Record<CodevalancheHarnessId,string>
/** Adapter selection follows the registered harness binding, never a model/provider label. */
export function resolveCodevalancheHarnessCommandAdapter(harnessId:string,driverId:string): {adapter:string|null;reason:string|null} {
  const descriptor=findCodevalancheHarness(harnessId)
  if(!descriptor)return {adapter:null,reason:"unknown-harness"}
  if(descriptor.integration!=="integrated")return {adapter:"local-only",reason:"harness-integration-blocked"}
  const compatible=descriptor.bindings.compatibleCloudDriverIds.includes(driverId)||descriptor.bindings.localDispatchDriverIds.includes(driverId)||descriptor.bindings.dispatchProviderIds.includes(driverId)
  if(!compatible)return {adapter:null,reason:"driver-harness-binding-mismatch"}
  return {adapter:CODEVALANCHE_HARNESS_COMMAND_ADAPTERS[descriptor.id],reason:null}
}
