import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium } from "@playwright/test"
import { onboardingBrowserBundle, onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { buildOnboardingCardProps } from "../components/codevalancheOnboardingCardFixture.mts"

let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
after(async () => { await browser?.close() })

function model(id: string, extra: Record<string, unknown> = {}) {
  return {
    id: `anthropic-cli:${id}`, label: id, provider: "anthropic-cli", providerStatus: "ready",
    modelChoice: { driverId: "anthropic-cli", modelId: id, connectionId: "claude-A", harnessId: "claude-code" },
    harnessAvailability: [{ harnessId: "claude-code", executable: true, reason: null }],
    ...extra,
  }
}
const accounts = { connections: [
  { connectionId: "claude-B", profileId: "B", alias: "Work", isActive: false },
  { connectionId: "claude-A", profileId: "A", alias: "Personal", isActive: true },
] }

const scenarios = [
  { name: "several models: the default one", models: [model("one"), model("two", { isDefault: true })], path: "claude", expected: ["anthropic-cli:two", "claude-A"] },
  { name: "several models and no default: the first", models: [model("one"), model("two")], path: "claude", expected: ["anthropic-cli:one", "claude-A"] },
  { name: "several accounts: the one already set", models: [model("one", accounts)], path: "claude", expected: ["anthropic-cli:one", "claude-A"] },
  { name: "nothing on the chosen path: nothing", models: [model("one")], path: "local", expected: null },
] as const

for (const scenario of scenarios) {
  test(`first task is ready to start: ${scenario.name}`, async (t) => {
    browser ??= await chromium.launch({ headless: true, args: ["--disable-gpu"] })
    const page = await browser.newPage()
    t.after(() => page.close())
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: await onboardingBrowserBundle(`
      import React from "react"; import { createRoot } from "react-dom/client";
      import { useCodevalancheOnboardingFirstTaskBinding } from "@/app/studio/_components/onboarding/useCodevalancheOnboardingFirstTaskBinding";
      function Harness() {
        const choice = useCodevalancheOnboardingFirstTaskBinding({ active: true, pathId: ${JSON.stringify(scenario.path)}, apiKeyProviderId: "openai" });
        const binding = choice.binding && [choice.binding.modelId, choice.binding.modelChoice.connectionId];
        return choice.loading ? null : <output>{JSON.stringify({ binding, error: choice.error })}</output>;
      }
      createRoot(document.getElementById("root")).render(<Harness />);
    `, {
      "../../../../lib/desktop/codevalancheDesktopModelPickerClient.ts": `exports.fetchCodevalancheDesktopModels = async () => (${JSON.stringify({ error: null, response: { models: scenario.models, connections: [], catalogGeneration: "g" } })})`,
    }) })
    assert.deepEqual(JSON.parse(await page.locator("output").innerText()), { binding: scenario.expected, error: false })
  })
}

test("a long model and account name leaves Check again and Start this task on the card", async (t) => {
  browser ??= await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  t.after(() => page.close())
  const props = {
    ...buildOnboardingCardProps({
      slideId: "task",
      firstTaskPlan: { ready: true, workspaceId: "w", projectKind: "user", promptKey: "studio.onboarding.task.prompt" } as never,
      firstTaskModelState: "ready",
    }),
    firstTaskChoices: [{ key: "k", label: "Haiku 4.5 · Claude Code · somebody.with.a.long.name@example.invalid" }],
    firstTaskChoiceKey: "k",
  }
  await page.setContent('<div id="root" style="width:880px"></div>')
  await page.addStyleTag({ content: await onboardingBrowserCss() })
  await page.addScriptTag({ content: await onboardingBrowserBundle(`
    import React from "react"; import { createRoot } from "react-dom/client";
    import { CodevalancheOnboardingSlideCard } from "@/app/studio/_components/onboarding/CodevalancheOnboardingCards";
    const noop = () => {};
    const handlers = Object.fromEntries(${JSON.stringify(Object.keys(props).filter((key) => typeof props[key as keyof typeof props] === "function"))}.map((key) => [key, noop]));
    createRoot(document.getElementById("root")).render(<CodevalancheOnboardingSlideCard {...${JSON.stringify(props)}} {...handlers} onSelectFirstTaskChoice={noop} onRetryFirstTaskChoices={noop} />);
  `) })
  const start = await page.getByTestId("codevalanche-onboarding-task-start").boundingBox()
  const again = await page.getByTestId("codevalanche-onboarding-task-model-retry").boundingBox()
  assert.ok(start && again)
  assert.ok(again.x + again.width <= start.x + start.width + 1, `Check again ends at ${again.x + again.width}, the card's content at ${start.x + start.width}`)
})
