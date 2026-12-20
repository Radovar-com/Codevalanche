import assert from "node:assert/strict"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { build } from "esbuild"

async function renderTransferPreview() {
  const root = path.resolve(import.meta.dirname, "../..")
  const out = await build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { ConversationTransferPreview, ConversationTransferReceipt } from "./app/studio/_components/CodevalancheConversationTransfer.tsx";
        import { publishCodevalancheTimePresentation } from "./lib/localization/codevalancheLocalePresentationRef.ts";
        publishCodevalancheTimePresentation({ locale: "en", timeFormat: "24-hour", timeZone: "UTC" });
        const messages = [
          { role: "assistant", title: "First reply", body: "First body", createdAt: "2026-01-01T00:00:01.000Z" },
          { role: "user", title: "Second prompt", body: "Second body", createdAt: "2026-01-01T00:00:02.000Z" }
        ];
        const render = (messages, total, willCreateConversation) => renderToStaticMarkup(createElement(ConversationTransferPreview, {
          preview: { title: "Synthetic", pending: messages.length, total, messages, willCreateConversation }
        }));
        export const pending = render(messages, 3, false);
        export const secondImport = render([], 3, false);
        export const newEmpty = render([], 0, true);
        export const existingEmpty = render([], 0, false);
        const receipt = (createdConversation) => renderToStaticMarkup(createElement(ConversationTransferReceipt, {
          result: { conversationId: "copy", total: 0, pending: 0, imported: 0, createdConversation }
        }));
        export const createdEmptyReceipt = receipt(true);
        export const existingEmptyReceipt = receipt(false);
      `,
      resolveDir: root,
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    packages: "external",
    jsx: "automatic",
    logLevel: "silent",
  })
  const module = { exports: {} as Record<
    "pending" | "secondImport" | "newEmpty" | "existingEmpty" | "createdEmptyReceipt" | "existingEmptyReceipt",
    string
  > }
  new Function("module", "exports", "require", out.outputFiles[0]!.text)(
    module, module.exports, createRequire(path.join(root, "package.json")),
  )
  return module.exports
}

const rendered = renderTransferPreview()

test("the rendered transfer preview lists exactly the pending rows and the visible metadata", async () => {
  const { pending, secondImport } = await rendered
  assert.match(pending, /Messages to import: 2 \/ 3/)
  assert.deepEqual([...pending.matchAll(/<li aria-label="([^"]*)"/gu)].map(match => match[1]), [
    "Assistant | 2026-01-01T00:00:01.000Z | First reply | First body",
    "User | 2026-01-01T00:00:02.000Z | Second prompt | Second body",
  ])
  const rows = [...pending.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gu)].map(match => match[1]!)
  const visible = rows.map(row => row.match(/>([^<]+)<\/span><time datetime="([^"]+)">([^<]+)<\/time><\/div><div[^>]*>([^<]*)<\/div><div[^>]*>([^<]*)<\/div>/iu)?.slice(1))
  assert.deepEqual(visible, [
    ["Assistant", "2026-01-01T00:00:01.000Z", "Jan 1, 2026, 00:00:01", "First reply", "First body"],
    ["User", "2026-01-01T00:00:02.000Z", "Jan 1, 2026, 00:00:02", "Second prompt", "Second body"],
  ])
  assert.match(secondImport, /Messages to import: 0 \/ 3/)
  assert.doesNotMatch(secondImport, /<li\b/u)
})

test("the empty preview distinguishes conversation creation from a repeated import", async () => {
  const { newEmpty, existingEmpty, createdEmptyReceipt, existingEmptyReceipt } = await rendered
  assert.match(newEmpty, /A new conversation will be created\./u)
  assert.match(existingEmpty, /This conversation already exists\./u)
  assert.notEqual(newEmpty, existingEmpty)
  assert.match(createdEmptyReceipt, /The conversation was created\./u)
  assert.match(existingEmptyReceipt, /This conversation already exists\./u)
})
