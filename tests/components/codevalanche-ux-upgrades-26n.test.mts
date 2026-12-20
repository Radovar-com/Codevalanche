import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import path from "node:path"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

const ROOT = process.cwd()

test("core UI/UX upgrades: DecisionSurface tone, Banner tint, AgentStatusDot size, AnchoredPopover dwell", () => {
  const decision = readFileSync(path.join(ROOT, "components/ui/decision-surface.tsx"), "utf8")
  assert.match(decision, /DECISION_SURFACE_TONE_CLASS/)
  assert.match(decision, /data-tone=\{tone\}/)

  const banner = readFileSync(path.join(ROOT, "components/ui/banner.tsx"), "utf8")
  assert.match(banner, /warning:.*var\(--cv-warning\)/)
  assert.match(banner, /danger:.*var\(--cv-danger\)/)

  const status = readFileSync(path.join(ROOT, "components/ui/status.tsx"), "utf8")
  assert.match(status, /size === 6 \? "size-1\.5" : size === 10/)

  const popover = readFileSync(path.join(ROOT, "components/ui/anchored-popover.tsx"), "utf8")
  assert.match(popover, /ANCHORED_POPOVER_OPEN_DELAY_MS = 300/)
})

test("UX interactive flows: ContextWindowMeter compact action, ProviderQuestionRow Back + StepProgress, Artifacts copy/actions/reset", async (t) => {
  const fixture = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": `
        const studio = require("@/lib/localization/codevalancheStudioLocalization")
        const snapshot = { translator: studio.useCodevalancheStudioLocalization().translator,
          resolution: { direction: "ltr", resolvedLocale: "en" } }
        exports.useCodevalancheLocalization = () => snapshot
        exports.getCodevalancheLocalizationSnapshot = () => snapshot
        exports.getCodevalancheLocalizationServerSnapshot = () => snapshot
        exports.useCodevalancheTextDirection = () => "ltr"
      `,
    },
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { TooltipProvider } from "@/components/ui/tooltip";
      import { ContextWindowMeter } from "@/app/studio/_components/ContextWindowMeter";
      import { ProviderQuestionRow } from "@/app/studio/_components/CodevalancheResponseTimelineProviderQuestionRow";
      import { CodevalancheStudioArtifactsView } from "@/app/studio/_components/CodevalancheStudioArtifactsPane";
      import { CodevalanchePlanReadyRow } from "@/app/studio/_components/CodevalanchePlanReadyRow";
      window.__uxLog = [];
      const question = {
        requestId: "q-1",
        status: "waiting",
        questions: [
          {
            id: "step-1",
            header: "Target",
            prompt: "Choose target",
            multiSelect: false,
            allowOther: true,
            options: [{ id: "opt-a", label: "Desktop" }, { id: "opt-b", label: "Web" }],
          },
          {
            id: "step-2",
            header: "Channel",
            prompt: "Choose channel",
            multiSelect: false,
            allowOther: false,
            options: [{ id: "stable", label: "Stable" }, { id: "beta", label: "Beta" }],
          },
        ],
      };
      function Harness() {
        const [selected, setSelected] = React.useState(null);
        const docs = [{ path: "docs/report.md", conversationId: "c1", agent: "codex", createdAt: "2026-11-26T12:00:00.000Z" }];
        const file = selected ? { path: selected, title: "report.md", kind: "markdown", content: "# Hello" } : null;
        return (
          <TooltipProvider>
            <div style={{ display: "grid", gap: 16, padding: 16 }}>
              <ContextWindowMeter
                selectedModelId="m1"
                contextOccupancy={{ activeContextTokens: 86000, effectiveWindowTokens: 100000, selectedModelId: "m1" }}
                compaction={{
                  available: true,
                  automatic: "supported",
                  onOpen: () => window.__uxLog.push("compact-open"),
                  onCompact: () => window.__uxLog.push("compact-run"),
                }}
              />
              <ProviderQuestionRow
                question={question}
                isSubmitting={false}
                stepped
                onSubmit={(answers) => window.__uxLog.push("submit:" + JSON.stringify(answers))}
              />
              <CodevalanchePlanReadyRow
                onImplement={() => window.__uxLog.push("plan-implement")}
                onRefine={() => window.__uxLog.push("plan-refine")}
                onDismiss={() => window.__uxLog.push("plan-dismiss")}
              />
              <CodevalancheStudioArtifactsView
                controls={null}
                copyText={async (text) => { window.__uxLog.push("copied:" + text) }}
                state={{
                  workspaceId: "w1",
                  workspaceRoot: "/repo",
                  conversationId: "c1",
                  selected,
                  documents: docs,
                  file,
                  phase: "ready",
                  error: null,
                  canOpenExternally: true,
                  refresh: () => {},
                  select: setSelected,
                  open: setSelected,
                  isUnseen: () => true,
                  onShowInFiles: (p) => window.__uxLog.push("show-files:" + p),
                  openDefault: async (p) => { window.__uxLog.push("open-default:" + p) },
                  pages: [], selectedPage: null, selectedOrigin: {}, openPage: () => {}, openPageId: () => {},
                }}
              />
            </div>
          </TooltipProvider>
        );
      }
      flushSync(() => createRoot(document.getElementById("root")).render(<Harness />));
      window.__ready = true;
    `,
  }, { viewport: { width: 1000, height: 900 } })

  const { page, errors } = fixture

  // 1. ContextWindowMeter renders Compact session button and fires onCompact
  await page.getByTestId("codevalanche-context-window-meter").click()
  await page.getByTestId("codevalanche-context-compact-now").click()

  // 2. ProviderQuestionRow stepped mode: answer step 1, go Next, go Back, type Other (clears radio)
  await page.getByRole("radio", { name: "Desktop" }).click()
  await page.getByTestId("provider-question-next").click()
  await page.getByTestId("provider-question-back").click()
  await page.getByTestId("provider-question-other").fill("Custom target")
  assert.equal(await page.getByRole("radio", { name: "Desktop" }).getAttribute("aria-checked"), "false")

  // 3. PlanReadyRow has primary Implement + Refine + Dismiss
  await page.getByTestId("plan-ready-row").getByRole("button").first().click()

  // 4. Artifacts: row does not duplicate filename, search no-match offers reset, detail Copy shows visual Check
  const rowText = await page.getByTestId("artifact-row").first().textContent()
  assert.ok(rowText && rowText.includes("docs") && !rowText.includes("docs/report.md"))
  await page.getByTestId("artifacts-search").fill("nonexistent-xyz")
  await page.getByTestId("artifacts-no-match").getByRole("button").click()
  await page.getByTestId("artifact-row").first().getByRole("button").first().click()
  await page.getByTestId("artifacts-copy-content").click()
  assert.equal(await page.getByTestId("artifacts-copy-content").getAttribute("data-copied"), "true")
  await page.getByTestId("artifacts-show-in-files").click()
  await page.getByTestId("artifacts-open-default").click()

  const log = await page.evaluate(() => (window as typeof window & { __uxLog: string[] }).__uxLog)
  assert.ok(log.includes("compact-open"))
  assert.ok(log.includes("compact-run"))
  assert.ok(log.includes("copied:# Hello"))
  assert.ok(log.includes("show-files:docs/report.md"))
  assert.ok(log.includes("open-default:docs/report.md"))
  assert.deepEqual(errors, [])
})

test("Round 2 UX & polish contracts: Universal Cmd+K wiring, Approval shortcuts, Tasks 0-count filter hiding, Archive Undo toast, explicit ConnectedServiceConversation props", () => {
  const shell = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioShellWorkspaceView.tsx"), "utf8")
  assert.match(shell, /id:\s*"pane:artifacts"/)
  assert.match(shell, /id:\s*"pane:changes"/)
  assert.match(shell, /id:\s*"pane:side-chat"/)
  assert.match(shell, /id:\s*"settings:providers"/)
  assert.match(shell, /id:\s*`project:\$\{ws\.id\}`/)
  assert.match(shell, /id:\s*`task:\$\{conv\.id\}`/)

  const runRows = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheResponseTimelineRunRows.tsx"), "utf8")
  assert.match(runRows, /\(event\.ctrlKey \|\| event\.metaKey\) && event\.key === "Enter"/)
  assert.match(runRows, /event\.key === "Escape"/)

  const cuRow = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheComputerUseApprovalRow.tsx"), "utf8")
  assert.match(cuRow, /\(event\.ctrlKey \|\| event\.metaKey\) && event\.key === "Enter"/)
  assert.match(cuRow, /event\.key === "Escape"/)

  const boards = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioHomeBoards.tsx"), "utf8")
  assert.doesNotMatch(boards, /Â·/)
  assert.match(boards, /value === "all" \|\| value === filter \|\| value === "claude" \|\| value === "chatgpt" \|\| count > 0/)

  const projectMenu = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioProjectOptionsMenu.tsx"), "utf8")
  assert.match(projectMenu, /showUndoToast\(\{/)
  assert.match(projectMenu, /unarchiveCodevalancheStudioProject/)

  const chatPanel = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatPanel.tsx"), "utf8")
  assert.doesNotMatch(chatPanel, /<ConnectedServiceConversation\s+\{\.\.\.connectedServices\}/)
})
