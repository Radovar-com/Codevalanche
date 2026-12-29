import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("conversation import has one named operation phase", () => {
  const component = readFileSync(new URL("../../app/studio/_components/CodevalancheConversationTransfer.tsx", import.meta.url), "utf8")
  const view = component.slice(component.indexOf("export function ConversationImportDialogView"))
  assert.equal(/\[busy, setBusy\]|\[failed, setFailed\]/u.test(view), false,
    "working and failed belong to the same operation phase")
  assert.equal(/useState<"idle"\s*\|\s*"preparing"\s*\|\s*"importing"\s*\|\s*"failed">\("idle"\)/u.test(view), true)
})

test("conversation import can retry both refusals and opens only the confirmed receipt", async t => {
  const preview = { title: "Synthetic conversation", total: 1, pending: 1, messages: [{ role: "user", title: "Question", body: "Example", createdAt: "2026-02-28T15:00:00Z" }], willCreateConversation: true }
  const result = { conversationId: "cwc_transfer_" + "1".repeat(64), total: 1, pending: 0, imported: 1, createdConversation: true }
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: {
      "next/navigation": 'exports.useRouter = () => { throw Error("Unexpected router access") }',
    },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": `
        const messages = ${JSON.stringify(Object.fromEntries(Object.entries(CODEVALANCHE_STUDIO_MESSAGES_EN).filter(([key]) => key.startsWith("studio.transfer."))))}
        const snapshot = { translator: { t: key => messages[key] || key, formattingLocale: "en-US" } }
        exports.getCodevalancheLocalizationSnapshot = exports.getCodevalancheLocalizationServerSnapshot = () => snapshot
        exports.useCodevalancheTextDirection = exports.readCodevalancheTextDirection = () => "ltr"
      `,
      "lib/localization/codevalancheSettingsLocalization": 'exports.translateCodevalancheSettings = key => ({"common.close":"Close","common.import":"Import"})[key] || key',
      "lib/desktop/conversation-transfer/conversationTransferClient": 'exports.createConversationTransfer = () => ({})',
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { ConversationImportDialogView } from "@/app/studio/_components/CodevalancheConversationTransfer"

      const fixture = window.__transfer = { files: [], writes: 0, imported: 0, opened: [], closed: 0, network: 0 }
      window.fetch = () => { fixture.network++; throw Error("Unexpected network access") }
      const prepare = file => {
        fixture.files.push(file.name)
        return new Promise((resolve, reject) => {
          fixture.rejectPreview = reject
          fixture.preview = () => resolve({
            preview: ${JSON.stringify(preview)},
            commit: () => {
              fixture.writes++
              return new Promise((resolve, reject) => {
                fixture.rejectImport = reject
                fixture.import = () => resolve(${JSON.stringify(result)})
              })
            },
          })
        })
      }

      function App() {
        const [open, setOpen] = React.useState(true)
        if (!open) return null
        return <ConversationImportDialogView workspaceName="Fixture workspace" prepare={prepare}
          onClose={() => { fixture.closed++; setOpen(false) }}
          onImported={() => fixture.imported++} onOpenConversation={id => fixture.opened.push(id)} />
      }
      flushSync(() => createRoot(document.getElementById("root")).render(<App />))
      window.__ready = true
    `,
  })

  const dialog = page.getByRole("dialog", { name: "Import conversation" })
  const picker = dialog.locator('input[type="file"]')
  const choose = dialog.getByRole("button", { name: "Choose file" })
  const submit = dialog.getByRole("button", { name: "Import", exact: true })
  const alert = dialog.getByRole("alert")
  const progress = dialog.getByText("Transferring…", { exact: true })
  const file = { name: "fixture.json", mimeType: "application/json", buffer: Buffer.from("{}") }

  await picker.setInputFiles(file)
  await progress.waitFor()
  await page.keyboard.press("Escape")
  assert.equal(await dialog.getAttribute("aria-busy"), "true")
  assert.equal(await choose.count(), 0)
  await page.evaluate(() => (window as any).__transfer.rejectPreview(new Error("Fixture preview refused")))
  await alert.waitFor()
  await choose.waitFor()
  assert.equal(await submit.count(), 0)

  await picker.setInputFiles(file)
  await progress.waitFor()
  assert.equal(await alert.count(), 0)
  await page.evaluate(() => (window as any).__transfer.preview())
  await submit.focus()
  await page.keyboard.press("Enter")
  await progress.waitFor()
  await page.keyboard.press("Escape")
  assert.equal(await dialog.getAttribute("aria-busy"), "true")
  assert.equal(await submit.count(), 0)
  assert.equal(await page.evaluate(() => (window as any).__transfer.writes), 1)

  await page.evaluate(() => (window as any).__transfer.rejectImport(new Error("Fixture import refused")))
  await alert.waitFor()
  assert.equal(await dialog.getByRole("heading", { name: preview.title }).count(), 1)
  await submit.focus()
  await page.keyboard.press("Enter")
  await progress.waitFor()
  assert.equal(await alert.count(), 0)
  await page.evaluate(() => (window as any).__transfer.import())

  await dialog.getByRole("status").filter({ hasText: "Imported messages: 1" }).waitFor()
  assert.equal(await submit.count(), 0)
  await dialog.getByRole("button", { name: "Open conversation" }).click()
  await dialog.waitFor({ state: "hidden" })
  assert.deepEqual(await page.evaluate(() => {
    const { files, writes, imported, opened, closed, network } = (window as any).__transfer
    return { files, writes, imported, opened, closed, network }
  }), { files: ["fixture.json", "fixture.json"], writes: 2, imported: 1, opened: [result.conversationId], closed: 1, network: 0 })
  assert.deepEqual(errors, [])
})
