import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * A computer where Claude Code has no sign-in of its own and one Claude account
 * was linked inside Codevalanche. Real Setup guide and real "AI apps on this PC"
 * row; only the host's answers are played.
 */
test("the Setup guide sees the linked Claude account, and Sign in says where it really continues", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheDesktopSetupGuideSection } from "@/app/studio/settings/_components/CodevalancheDesktopSetupGuideSection";
      import { AiConnectionsRuntimeSetup } from "@/app/studio/settings/_components/AiConnectionsRuntimeSetup";
      const row = (providerId, label, cliId) => ({ providerId, label, runtime: { providerId, status: "not_signed_in", message: "" },
        effectiveReadiness: { status: "not_signed_in", message: "" }, cli: { cliId, label, state: "auth_required", detectedVersion: "2.1.98" } });
      const answers = {
        "providers/inventory": { ok: true, inventory: { schema: "codevalanche.desktop.runtime-inventory@2", observedAt: "2026-12-23T16:00:00.000Z",
          freshness: { source: "observed", ageMs: 0, ttlMs: 60000 }, providers: [row("anthropic-cli", "Claude Code", "claude"), row("codex", "Codex", "codex")] } },
        "claude/accounts": { ok: true, accounts: [{ profileId: "acct_0123abcd", credentialPresent: true, verificationState: "verified", signedIn: true }] },
        "codex/accounts": { ok: true, accounts: [] },
        "claude/auth": { ok: true, action: "login" },
      };
      globalThis.fetch = async (url) => {
        const path = String(url).split("?")[0].split("/codevalanche-desktop/")[1];
        return answers[path] ? Response.json(answers[path]) : new Response(null, { status: 503 });
      };
      const claude = { cliId: "claude", label: "Claude Code", state: "auth_required", compatibility: "supported", readiness: "auth_required", remediation: null, updateRoute: { kind: "unavailable", evidence: { kind: "refusal", detail: "" } } };
      createRoot(document.getElementById("root")).render(<>
        <CodevalancheDesktopSetupGuideSection />
        <AiConnectionsRuntimeSetup clis={[claude]} onChanged={() => {}} />
      </>);
      globalThis.__ready = true;
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.getByText("Signed in: Claude Code", { exact: true }).waitFor({ timeout: 5_000 })
  assert.equal(await page.getByText(/not signed in/u).count(), 0)

  await page.getByTestId("ai-runtime-sign-in-claude").click()
  await page.getByText("Finish signing in in your browser.").waitFor({ timeout: 5_000 })
  assert.equal(await page.getByText(/opened in a separate window/u).count(), 0)
  assert.deepEqual(errors, [])
})

test("\"Finish setup\" goes away once a linked account can run, and stays while nothing can", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheStudioSidebarSetupNotice } from "@/app/studio/_components/CodevalancheStudioSidebarSetupNotice";
      globalThis.__asked = 0;
      globalThis.fetch = async (url) => {
        if (!String(url).includes("/claude/accounts")) return new Response(null, { status: 503 });
        globalThis.__asked += 1;
        return Response.json({ ok: true, accounts: globalThis.__accounts });
      };
      const root = createRoot(document.getElementById("root"));
      globalThis.__mount = (accounts) => { globalThis.__accounts = accounts; root.render(<CodevalancheStudioSidebarSetupNotice key={accounts.length} />); };
      globalThis.__ready = true;
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/desktop/codevalancheDesktopModeClient": "exports.readCodevalancheDesktopModeFromGlobal=()=>({enabled:true});",
      "app/studio/_components/onboarding/CodevalancheOnboardingGate": 'exports.CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT="walk";exports.requestCodevalancheOnboardingWalkAt=()=>{};',
      "app/studio/_components/onboarding/codevalancheOnboardingStore": 'exports.loadCodevalancheOnboardingRecord=async()=>({ok:true,onboarding:{progress:{status:"dismissed"}}});',
      "lib/ui/codevalancheStudioBackgroundReads": "exports.runAfterCodevalancheStudioBootAdmission=(read)=>read();",
      "lib/desktop/codevalancheDesktopRuntimeInventoryClient": 'exports.fetchCodevalancheDesktopRuntimeInventory=async()=>({ok:true,inventory:{providers:[{providerId:"anthropic-cli",label:"Claude Code",effectiveReadiness:{status:"not_signed_in"},cli:{cliId:"claude",label:"Claude Code",state:"auth_required",detectedVersion:"2.1.98",executablePath:"/usr/bin/claude"}}]}});',
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  type Host = { __mount: (accounts: unknown[]) => void; __asked: number }
  const mount = (accounts: unknown[]) => page.evaluate((rows) => (globalThis as unknown as Host).__mount(rows), accounts)
  const row = page.getByTestId("codevalanche-sidebar-finish-setup")
  await mount([])
  await row.waitFor()
  await mount([{ profileId: "acct_0123abcd", signedIn: true }])
  await page.waitForFunction(() => (globalThis as unknown as Host).__asked === 2)
  // The answer has been drawn.
  await page.evaluate(() => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn))))
  assert.equal(await row.count(), 0)
  assert.deepEqual(errors, [])
})
