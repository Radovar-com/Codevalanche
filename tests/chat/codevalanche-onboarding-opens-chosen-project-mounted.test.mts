import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium } from "@playwright/test"
import { onboardingBrowserBundle } from "../components/onboardingBrowserFixture.mts"

// The shipping gate, with only its host replaced: the slides, the session, the
// saved settings and the router. A person who chose a folder in the first-run
// walk must land in that project however they leave the walk; otherwise their
// first message runs in a private folder.
let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
after(async () => { await browser?.close() })

const CHOSEN = "/studio?workspaceId=project-1&conversationId=draft-new"
const choose = `walk().onProjectRegistered({ id: "project-1", name: "Mine", rootDir: "/home/me/mine" })`
const other = `walk().onProjectRegistered({ id: "project-2", name: "Other", rootDir: "/home/me/other" })`
const start = `walk().onRunFirstTask({ workspaceId: walk().evidenceContext.selectedWorkspaceId, prompt: "Look around", modelBinding: { catalogGeneration: "g" }, isCurrent: () => true })`
const interrupt = (step: string) => `(() => { const pending = ${start}; ${step}; return pending })()`

const scenarios: ReadonlyArray<{ name: string; steps: readonly string[]; pushes: readonly string[] }> = [
  { name: "Start working after choosing a folder", steps: [choose, `walk().onClose("finished")`], pushes: [CHOSEN] },
  { name: "Set up later after choosing a folder", steps: [choose, `walk().onClose("resume_later")`], pushes: [CHOSEN] },
  { name: "a Settings link after choosing a folder", steps: [choose, `walk().onClose("settings_target")`], pushes: [CHOSEN] },
  {
    name: "the last folder chosen wins",
    steps: [`walk().onProjectRegistered({ id: "project-0", name: "Old", rootDir: "/home/me/old" })`, choose, `walk().onClose("finished")`],
    pushes: [CHOSEN],
  },
  { name: "Start working without a folder", steps: [`walk().onClose("finished")`], pushes: [] },
  {
    name: "Start this task opens the project once",
    steps: [choose, start, `walk().onClose("finished")`],
    pushes: [CHOSEN],
  },
  {
    name: "closing while the draft is read cancels the first task",
    steps: [choose, interrupt(`walk().onClose("resume_later")`)],
    pushes: [CHOSEN],
  },
  {
    name: "choosing a different folder while the draft is read cancels the first task",
    steps: [choose, interrupt(other), `walk().onClose("finished")`],
    pushes: ["/studio?workspaceId=project-2&conversationId=draft-new"],
  },
  {
    name: "a second walk without a choice does not reopen the first project",
    steps: [choose, `walk().onClose("finished")`, `window.dispatchEvent(new CustomEvent("codevalanche-studio-open-setup-guide"))`, `walk().onClose("finished")`],
    pushes: [CHOSEN],
  },
  {
    name: "the first task follows the project opened between walks without popstate",
    steps: [
      other,
      choose, `walk().onClose("finished")`,
      `window.history.pushState(null, "", "/studio?workspaceId=project-2&conversationId=conversation-2")`,
      `window.dispatchEvent(new CustomEvent("codevalanche-studio-open-setup-guide", { detail: { slideId: "task" } }))`,
      start,
      `walk().onClose("finished")`,
    ],
    pushes: [CHOSEN, "/studio?workspaceId=project-2&conversationId=draft-new"],
  },
]

for (const scenario of scenarios) {
  test(`first-run walk: ${scenario.name}`, async (t) => {
    browser ??= await chromium.launch({ headless: true, args: ["--disable-gpu"] })
    const context = await browser.newContext()
    t.after(() => context.close())
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await context.route("**/*", (route) => new URL(route.request().url()).pathname === "/fixture"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
      : route.fulfill({ contentType: "application/json", body: '{"ok":true,"workspaces":[]}' }))
    const bundle = await onboardingBrowserBundle(`
      import React from "react"; import { createRoot } from "react-dom/client";
      import { CodevalancheOnboardingGate } from "@/app/studio/_components/onboarding/CodevalancheOnboardingGate";
      window.pushes = [];
      createRoot(document.getElementById("root")).render(<CodevalancheOnboardingGate />);
    `, {
      "next/navigation": `const router = { push: (href) => window.pushes.push(href), refresh() {} }; exports.useRouter = () => router`,
      "@/lib/codevalanche/session/useCodevalancheSession": `const session = { tenantId: "t", userId: "u" }; exports.useCodevalancheSession = () => ({ session })`,
      "@/lib/codevalanche/session/codevalancheSessionStore.ts": `exports.getCodevalancheSessionSnapshot = () => ({ sessionGeneration: 1, session: { tenantId: "t", userId: "u" } })`,
      "@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility": `exports.useCodevalancheWelcomeScreenShown = () => false`,
      "@/lib/desktop/codevalancheDesktopModeClient": `exports.readCodevalancheDesktopModeFromGlobal = () => ({ enabled: true })`,
      "@/lib/desktop/settings/codevalancheDesktopSettingsClient": `exports.fetchCodevalancheDesktopSettings = async () => ({ ok: true, source: "default", settings: { providers: [] } })`,
      "./codevalancheOnboardingStore": `exports.readLastConfirmedCodevalancheOnboardingRecord = () => null`,
      "./codevalancheOnboardingActions": `exports.seedCodevalancheOnboardingFirstTask = async task => {
        window.attempt = task.workspaceId;
        await Promise.resolve();
        return { ok: task.isCurrent() };
      }`,
      "./CodevalancheOnboardingOverlay": `
        const React = require("react");
        exports.CodevalancheOnboardingOverlay = (props) => { window.walkProps = props; return React.createElement("div", { "data-testid": "walk" }, "walk") }`,
    })
    await page.goto("http://127.0.0.1:4613/fixture")
    await page.addScriptTag({ content: bundle })
    for (const step of scenario.steps) {
      // Every step but reopening the guide acts on an open walk.
      if (step.startsWith("walk()")) await page.getByTestId("walk").waitFor()
      if (step.startsWith("window.history")) await page.getByTestId("walk").waitFor({ state: "detached" })
      const result = await page.evaluate(`(async () => { const walk = () => window.walkProps; return await ${step} })()`)
      if (step === choose) await page.waitForFunction("window.walkProps.evidenceContext.selectedWorkspaceId === 'project-1'")
      if (step.includes(start)) {
        const recipient = step === start ? scenario.pushes.at(-1) : CHOSEN
        assert.equal(await page.evaluate("window.attempt"), new URL(recipient!, "http://fixture").searchParams.get("workspaceId"))
        assert.equal(result, step === start)
        // Closing alone can navigate too, so require a successful start to have navigated already.
        if (step === start) assert.deepEqual(await page.evaluate("window.pushes"), scenario.pushes)
      }
    }
    await page.getByTestId("walk").waitFor({ state: "detached" })
    assert.deepEqual(await page.evaluate("window.pushes"), scenario.pushes)
    assert.deepEqual(errors, [])
  })
}
