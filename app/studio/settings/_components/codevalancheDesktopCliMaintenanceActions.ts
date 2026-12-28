import type { CliUpdated, CliPendingRestart, CliRefused } from "../../../../lib/generated/contracts/cli-command-replies.ts"
import type { AutoUpdateReport } from "../../../../lib/generated/contracts/auto-update-report.ts"
import { ActiveState, PackReady, PackFailure } from "../../../../lib/generated/contracts/maintenance-replies.ts"
import { CODEVALANCHE_ROUTE_NO_LIMIT, codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

// Older shells return only the acknowledged flag or error word.
const packConfirmation = PackReady.pick({ ok: true })
const packError = PackFailure.pick({ error: true })

type FetchResponse=(input:string,init?:Omit<RequestInit,"signal">&{readonly signal?:AbortSignal})=>Promise<{readonly ok:boolean;json():Promise<unknown>}>
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value)

export function isCodevalancheDesktopCliUpdateActionDisabled(
  progress: {readonly phase:"validating"|"updating"|"rechecking"|"complete"|"failed";readonly pendingRestart:boolean;readonly error:string|null}|undefined,
  recovered:boolean,
  currentRouteKind?:string,
):boolean {
  return !recovered
    || progress?.phase === "validating"
    || progress?.phase === "updating"
    || progress?.phase === "rechecking"
    || (progress?.phase === "complete" && progress.pendingRestart)
    || (currentRouteKind !== undefined
      && currentRouteKind !== "unavailable"
      && !["claude_native_self_update", "codex_release_update", "codevalanche_release"].includes(currentRouteKind))
}

export async function runCodevalancheDesktopCodexRuntimePackInstall(
  fetchImpl: FetchResponse = codevalancheRouteFetch,
  from?: "manifest",
): Promise<{readonly ok:boolean;readonly error:string|null}> {
  try {
    const response=await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/runtime-packs"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"install",packId:"codex-cli-win32-x64",...(from?{from}:{})}),
      // A download of the whole CLI pack: no limit, a timeout would call a running install "failed".
      ...CODEVALANCHE_ROUTE_NO_LIMIT})
    const body=await response.json().catch(()=>null)
    if(response.ok && packConfirmation.safeParse(body).data?.ok === true)return {ok:true,error:null}
    return {ok:false,error:packError.safeParse(body).data?.error ?? "codex_runtime_pack_install_failed"}
  }catch{return {ok:false,error:"codex_runtime_pack_install_failed"}}
}

type CliUpdateBridgeGlobal={readonly codevalancheDesktop?:{readonly cliUpdates?:{readonly update?:(cliId:"claude"|"gemini"|"kimi"|"codex")=>Promise<unknown>}}}

/** Native Claude and Codex updates only. Other CLIs belong to the user's installation. */
export async function runCodevalancheDesktopCliUpdate(
  cliId: "claude" | "gemini" | "kimi" | "codex",
  globalLike: CliUpdateBridgeGlobal = globalThis as CliUpdateBridgeGlobal,
): Promise<{
  readonly ok: CliUpdated["ok"]
  readonly error: CliRefused["error"] | null
  readonly outcome?: CliUpdated["outcome"] | CliPendingRestart["outcome"]
  readonly beforeVersion?: CliUpdated["beforeVersion"]
  readonly afterVersion?: CliUpdated["afterVersion"]
  readonly pendingRestart?: CliUpdated["pendingRestart"] | CliPendingRestart["pendingRestart"]
  readonly stagedVersion?: NonNullable<CliPendingRestart["stagedVersion"]>
}> {
  if (cliId !== "claude" && cliId !== "codex") return { ok: false, error: "cli_update_route_unavailable" }
  const update = globalLike.codevalancheDesktop?.cliUpdates?.update
  if (typeof update !== "function") return { ok: false, error: "cli_update_bridge_unavailable" }
  try {
    const result = await update(cliId)
    if (!result || typeof result !== "object") return { ok: false, error: "cli_update_response_invalid" }
    if ("ok" in result && result.ok === true
        && "outcome" in result && result.outcome === "updated"
        && "beforeVersion" in result && typeof result.beforeVersion === "string"
        && "afterVersion" in result && typeof result.afterVersion === "string") {
      return {
        ok: true,
        error: null,
        outcome: "updated",
        beforeVersion: result.beforeVersion,
        afterVersion: result.afterVersion,
        pendingRestart: false,
      } satisfies Pick<CliUpdated, "ok" | "outcome" | "beforeVersion" | "afterVersion" | "pendingRestart"> & { error: null }
    }
    if ("ok" in result && result.ok === true
        && "outcome" in result && result.outcome === "pending_restart"
        && "pendingRestart" in result && result.pendingRestart === true
        && "stagedVersion" in result && typeof result.stagedVersion === "string") {
      return {
        ok: true,
        error: null,
        outcome: "pending_restart",
        pendingRestart: true,
        stagedVersion: result.stagedVersion,
      } satisfies Pick<CliPendingRestart, "ok" | "outcome" | "pendingRestart" | "stagedVersion"> & { error: null }
    }
    return {
      ok: false,
      error: "error" in result && typeof result.error === "string" ? result.error : "cli_update_failed",
    } satisfies CliRefused
  } catch {
    return { ok: false, error: "cli_update_failed" }
  }
}

/** One automatic-update run's decisions, written to sidecar.log by the sidecar. A log that fails changes nothing. */
export async function reportCodevalancheDesktopCliAutoUpdateRun(report:AutoUpdateReport,fetchImpl:FetchResponse=codevalancheRouteFetch):Promise<void> {
  try{await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/providers/qualification/updates/auto-update"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(report)})}catch{/* the decision stands without its line */ return}
}

/** Whether a run uses the CLI now, from the same gate the update itself takes; a throw means unknown. */
export async function readCodevalancheDesktopCliUpdateInUse(cliId:"codex"|"claude"|"gemini"|"kimi",fetchImpl:FetchResponse=codevalancheRouteFetch):Promise<boolean> {
  const response=await fetchImpl(`${codevalancheRoutePath("/api/codevalanche-desktop/providers/qualification/updates/active")}?cliId=${cliId}`,{method:"GET",cache:"no-store"})
  const body=await response.json().catch(()=>null)
  const state = response.ok ? ActiveState.safeParse(body).data : undefined
  if (state?.ok === true && state.cliId === cliId) return state.inUse
  throw Error(record(body)&&typeof body.error==="string"&&/^[a-z_]{1,160}$/u.test(body.error)?body.error:"cli_update_active_state_unknown")
}
