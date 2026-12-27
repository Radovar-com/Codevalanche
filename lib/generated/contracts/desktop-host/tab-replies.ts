// Generated from the native tab lifecycle. Do not edit.
import { readExactSerializableRecordOrNull } from "../../../core/readExactSerializableRecord.ts"

export const tabFields = {
  "close_tab": {
    "required": [
      "tabId"
    ],
    "optional": []
  },
  "set_tab_bounds": {
    "required": [
      "tabId",
      "bounds"
    ],
    "optional": []
  },
  "set_tab_visibility": {
    "required": [
      "tabId",
      "visible"
    ],
    "optional": []
  },
  "navigate_tab": {
    "required": [
      "tabId",
      "url"
    ],
    "optional": []
  },
  "traverse_history": {
    "required": [
      "tabId",
      "direction"
    ],
    "optional": []
  },
  "create_tab": {
    "required": [
      "workspaceId",
      "tabId",
      "url",
      "bounds",
      "visible"
    ],
    "optional": [
      "owner"
    ]
  },
  "set_tab_cutouts": {
    "required": [
      "tabId",
      "cutouts"
    ],
    "optional": []
  }
} as const
export const tabLimits = {"maxTab":128,"maxWorkspace":160,"maxBound":32768,"maxUrl":2048,"maxTitle":512} as const
const failures = ["unauthorized_sender","host_authority_unavailable","user_browser_workspace_id_invalid","user_browser_tab_id_invalid","user_browser_url_denied","user_browser_bounds_invalid","user_browser_tab_already_exists","user_browser_tab_not_found","user_browser_operation_failed"] as const
export type TabFailure = typeof failures[number]
export type TabReply = {"ok":true} | { readonly ok: false; readonly error: TabFailure }
export interface TabRequest {
  close_tab: { readonly tabId: string }
  set_tab_bounds: { readonly tabId: string; readonly bounds: import("../../../desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts").CodevalancheDesktopHostUserBrowserBounds }
  set_tab_visibility: { readonly tabId: string; readonly visible: boolean }
  navigate_tab: { readonly tabId: string; readonly url: string }
  traverse_history: { readonly tabId: string; readonly direction: "back" | "forward" }
  create_tab: { readonly workspaceId: string; readonly tabId: string; readonly url: string; readonly bounds: import("../../../desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts").CodevalancheDesktopHostUserBrowserBounds; readonly visible: boolean; readonly owner?: string }
  set_tab_cutouts: { readonly tabId: string; readonly cutouts: readonly import("../../../desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts").CodevalancheDesktopHostUserBrowserCutout[] }
}

export function readTabReply(raw: unknown) {
  if (readExactSerializableRecordOrNull(raw, ["ok"])?.ok === true) return { kind: "applied", ok: true } as const
  const refused = readExactSerializableRecordOrNull(raw, ["ok", "error"])
  const error = failures.find(code => code === refused?.error)
  if (refused?.ok === false && error) return { kind: "refused", ok: false, error } as const
  return { kind: "invalid", ok: false, error: "user_browser_operation_failed" } as const
}

export async function invokeTab(send: (() => Promise<unknown>) | undefined) {
  if (!send) return { kind: "unavailable", ok: false, error: "host_authority_unavailable" } as const
  try { return readTabReply(await send()) }
  catch { return { kind: "transport", ok: false, error: "user_browser_operation_failed" } as const }
}
