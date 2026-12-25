/**
 * The Browser panel's History / Downloads drawer, MOUNTED: the real panel, its
 * navigation hook, the consent watch and the data client; only the network is
 * answered here, as desktop/native/rust/browser-data/src/routes.rs answers
 * (`{ ok: true, entries }`, or 500 `{ ok: false, error }`).
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const VISIT = { workspaceId: "w1", url: "https://docs.example/", title: "Docs", visitedAt: "2026-12-20T10:00:00.000Z", visitCount: 1 }
const DOWNLOAD = { id: "d1", workspaceId: "w1", filename: "report.pdf", url: "https://docs.example/report.pdf", savedPath: "C:\\Users\\me\\report.pdf", status: "saved", startedAt: "2026-12-20T10:00:00.000Z" }
const QUESTION = { id: "q1", kind: "open_website", workspaceId: "w1", origin: "https://docs.example", url: "https://docs.example/", filename: "", requestedAt: "2026-12-20T10:00:00.000Z", expiresAt: null, askWhereToSave: false, defaultDirectory: "", runKey: null }

let bundle: Promise<string> | null = null
const build = () => bundle ??= buildCodevalancheChromiumBundle({
  stubsBySpec: { "next/dynamic": `const React=require("react");exports.__esModule=true;exports.default=(loader)=>{const C=React.lazy(()=>loader().then(c=>({default:c.default??c})));return props=>React.createElement(React.Suspense,{fallback:null},React.createElement(C,props))};` },
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "components/ui/icons": CODEVALANCHE_ICON_STUB,
  },
  entry: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { CodevalancheStudioBrowserPanel } from "@/app/studio/_components/CodevalancheStudioBrowserPanel";
    const net: any = { history: [], downloads: [], consent: [], down: false, reads: 0, removeRefused: false };
    (window as any).__net = net;
    window.fetch = async (input: any, init: any = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const refused = () => Response.json({ ok: false, error: "browser_data_unavailable" }, { status: 500 });
      if (url.pathname.endsWith("/browser/history")) {
        if (init.method === "DELETE") return net.removeRefused ? refused() : Response.json({ ok: true });
        if (init.method === "POST") return Response.json({ ok: true, persisted: true });
        net.reads += 1;
        return net.down ? refused() : Response.json({ ok: true, entries: net.history });
      }
      if (url.pathname.endsWith("/browser/downloads")) return net.down ? refused() : Response.json({ ok: true, entries: net.downloads });
      if (url.pathname.endsWith("/browser/consent")) return net.down ? refused() : Response.json({ ok: true, requests: net.consent, cursor: "c" });
      return Response.json({ ok: false, error: "not_in_this_test" }, { status: 404 });
    };
    createRoot(document.getElementById("root")).render(<CodevalancheStudioBrowserPanel selectedWorkspaceId="w1" selectedWorkspaceName="Fixture"
      previewUrl={null} previewState={{}} inspectorState={{}} previewDispatch={() => {}} previewInspectorEnabled={false}
      onSubmitPreviewEvidencePrompt={async () => ({})} onRefreshPreview={() => {}} />);
    (window as any).__ready = true;
  `,
})

async function open(t: TestContext) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await build(), { fakeClock: true })
  page.setDefaultTimeout(8_000)
  const set = (values: Record<string, unknown>) => page.evaluate((values) => { Object.assign((window as any).__net, values) }, values)
  const drawer = async (name: "History" | "Downloads") => {
    await page.getByRole("button", { name: CODEVALANCHE_STUDIO_MESSAGES_EN["studio.remaining.browserOptions"], exact: true }).click()
    await page.getByTestId(`codevalanche-browser-menu-${name.toLowerCase()}`).click()
  }
  const failed = page.getByTestId("codevalanche-browser-data-read-failed")
  return { page, errors, set, drawer, failed }
}

test("history that could not be read says so, never \"no pages visited\", and Retry brings it", async (t) => {
  const { page, errors, set, drawer, failed } = await open(t)
  await set({ down: true, history: [VISIT] })
  await drawer("History")
  await failed.waitFor()
  assert.match(await failed.innerText(), /The browsing history could not be read\./)
  assert.equal(await page.getByText("No pages visited in this project yet.").count(), 0)
  await set({ down: false })
  await failed.getByRole("button", { name: CODEVALANCHE_STUDIO_MESSAGES_EN["studio.core.retry"], exact: true }).click()
  await page.getByTestId("codevalanche-browser-history-row").waitFor()
  assert.equal(await failed.count(), 0)
  assert.deepEqual(errors, [])
})

test("the Downloads drawer shows a file saved after the panel opened, and keeps it when a later read fails", async (t) => {
  const { page, errors, set, drawer, failed } = await open(t)
  await drawer("Downloads")
  await page.getByText("No downloads in this project yet.").waitFor()
  await drawer("Downloads")
  await set({ downloads: [DOWNLOAD] })
  await drawer("Downloads")
  const row = page.getByTestId("codevalanche-browser-download-row")
  await row.waitFor()
  await drawer("Downloads")
  await set({ down: true })
  await drawer("Downloads")
  await failed.waitFor()
  assert.equal(await row.count(), 1, "what was read before stays under the failure")
  assert.deepEqual(errors, [])
})

test("a history entry that could not be removed stays and says so", async (t) => {
  const { page, errors, set, drawer } = await open(t)
  await set({ history: [VISIT], removeRefused: true })
  await drawer("History")
  const row = page.getByTestId("codevalanche-browser-history-row")
  await row.getByRole("button").last().click()
  await page.getByText("Browsing data could not be cleared.").waitFor()
  assert.equal(await row.count(), 1)
  assert.deepEqual(errors, [])
})

test("the agent's question stays on screen when one read of the questions fails", async (t) => {
  const { page, errors, set } = await open(t)
  await set({ consent: [QUESTION] })
  await page.clock.runFor(5_100)
  const banner = page.getByTestId("codevalanche-browser-consent-banner")
  await banner.waitFor()
  await set({ down: true })
  await page.clock.runFor(10_200)
  assert.equal(await banner.count(), 1, "a failed read is not an answered question")
  await set({ down: false, consent: [] })
  await page.clock.runFor(5_100)
  await banner.waitFor({ state: "detached" })
  assert.deepEqual(errors, [])
})
