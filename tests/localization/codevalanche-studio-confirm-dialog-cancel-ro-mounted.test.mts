import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioSidebarSource } from "../helpers/readCodevalancheStudioSidebarSource.mts"

import ts from "typescript"

import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const dialogs = [
  { file: "app/studio/_components/CodevalancheStudioConversationSidebar.tsx", id: "remove-project-confirm-dialog" },
  { file: "app/studio/_components/CodevalancheStudioConversationSidebar.tsx", id: "archived-delete-conversation-confirm-dialog" },
  { file: "app/studio/_components/CodevalancheConversationOptionsDialogs.tsx", id: "delete-conversation-confirm-dialog" },
  { file: "app/studio/_components/CodevalancheConversationOptionsDialogs.tsx", id: "archive-conversation-confirm-dialog" },
] as const

async function productionDialogJsx(file: string, id: string): Promise<string> {
  const source = ts.createSourceFile(file,
    file.endsWith("CodevalancheStudioConversationSidebar.tsx")
      ? readCodevalancheStudioSidebarSource()
      : await fs.readFile(path.join(import.meta.dirname, "../..", file), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let result: string | undefined
  const visit = (node: ts.Node): void => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "ConfirmDialog") {
      const testId = node.attributes.properties.find((property): property is ts.JsxAttribute => ts.isJsxAttribute(property) && property.name.text === "testId")
      if (testId?.initializer && ts.isStringLiteral(testId.initializer) && testId.initializer.text === id) result = node.getText(source)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(result, `the real ${id} JSX must exist`)
  return result
}

test("Romanian project and chat confirmations render a Romanian Cancel button", async (t) => {
  const entries = await Promise.all(dialogs.map(async ({ file, id }) => `${JSON.stringify(id)}: (${await productionDialogJsx(file, id)})`))
  const entry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { ConfirmDialog } from "@/components/ui/confirm-dialog";
    import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization";
    const projectPendingRemoval = { name: "Proiect" };
    const archivedPendingDelete = { conversation: { title: "Arhivă" } };
    const projectActionError = null;
    const isRemovingProject = false;
    const isDeletingArchivedConversation = false;
    const setProjectPendingRemoval = () => {};
    const setArchivedPendingDelete = () => {};
    const handleRemoveProject = () => {};
    const handleDeleteArchivedConversation = () => {};
    const input = {
      deleteConversation: { title: "Discuție" }, archiveConversation: { title: "Discuție" },
      deleteError: null, archiveError: null, isMutating: false,
      setDeleteConversation() {}, setDeleteError() {}, setArchiveConversation() {}, setArchiveError() {},
      onDelete() {}, onArchive() {},
    };
    const confirmations = { ${entries.join(",\n")} };
    const root = createRoot(document.getElementById("root"));
    globalThis.__mount = (id) => root.render(confirmations[id]);
    globalThis.__ready = true;
  `
  const copy = JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_RO)
  const script = await buildCodevalancheChromiumBundle({
    entry,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `
        const COPY = ${copy};
        exports.translateCodevalancheStudio = (key) => COPY[key] ?? key;
      `,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  for (const { id } of dialogs) {
    await page.evaluate((value) => (globalThis as { __mount: (id: string) => void }).__mount(value), id)
    const dialog = page.getByTestId(id)
    await dialog.waitFor()
    assert.equal(await dialog.locator("button").first().innerText(), "Anulează", id)
  }
  assert.deepEqual(errors, [])
})
