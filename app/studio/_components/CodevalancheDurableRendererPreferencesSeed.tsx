import { headers } from "next/headers"

import { readCodevalancheCspNonce } from "@/lib/security/codevalancheCspNonce.ts"

import { buildStudioDurableRendererPreferencesSeedScript } from "@/lib/codevalanche/studio/studioDurableRendererPreferencesSeed.ts"
import { readStudioAppUiState } from "@/lib/codevalanche/studio/studioUiStateStore.ts"
import { resolveCodevalancheWorkspaceTenantContext } from "@/lib/codevalanche/workspace/workspaceTenantContext.ts"

/**
 * Audit UI-04 (26 Sep 2026): puts the kept renderer preferences (appearance,
 * Activity Inbox, analytics consent, update "Later", What's New) back into this
 * boot's empty `localStorage` before the page reads them. See
 * `studioDurableRendererPreferencesSeed.ts`. Renders nothing when nothing is
 * kept or the kept state cannot be read: the page then starts as it did.
 */
export async function CodevalancheDurableRendererPreferencesSeed() {
  const script = await readSeedScript()
  if (!script) return null
  // An inline script: without this request's CSP nonce the page refuses it (S1-CSP).
  const nonce = await readCodevalancheCspNonce()
  return <script nonce={nonce} data-codevalanche-durable-preferences="" dangerouslySetInnerHTML={{ __html: script }} />
}

async function readSeedScript(): Promise<string | null> {
  try {
    const tenantContext = resolveCodevalancheWorkspaceTenantContext(
      new Request("http://codevalanche.local/studio", { headers: new Headers(await headers()) }),
    )
    const document = await readStudioAppUiState({ tenantId: tenantContext.tenantId, userId: tenantContext.userId })
    return document ? buildStudioDurableRendererPreferencesSeedScript(document.rendererPreferences) : null
  } catch {
    return null
  }
}
