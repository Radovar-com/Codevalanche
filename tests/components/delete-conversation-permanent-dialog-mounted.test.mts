import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// CODEVALANCHE_DELETE_DIALOG_SHOTS=<folder> also writes screenshots (for the owner's review only).
const SHOTS = process.env.CODEVALANCHE_DELETE_DIALOG_SHOTS || null
const ENTRY = `import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheConversationOptionsDialogs as Dialogs} from '@/app/studio/_components/CodevalancheConversationOptionsDialogs';
      const noop=()=>{};
      function App(){const [working,setWorking]=React.useState(false);window.__working=setWorking;
        return <Dialogs editingConversation={null} setEditingConversation={noop} draftTitle="" setDraftTitle={noop}
          archiveConversation={null} setArchiveConversation={noop} archiveError={null} setArchiveError={noop}
          deleteConversation={{id:'c1',title:'Fix the login page'}} setDeleteConversation={noop} deleteError={null} setDeleteError={noop}
          isMutating={false} onRename={noop} onArchive={noop} onDelete={noop} stillWorking={working}/>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`

// Maintainer, 13 Nov 2026: Delete is permanent. The confirmation says plainly it cannot be undone,
// and warns first when the agent is still working (deleting stops it).
// 26 Dec 2026: the confirmation is two short sentences. What Claude Code, Codex and old backups may
// still hold is in docs/deleting-conversations.md, not in the window.
test("the delete confirmation says it cannot be undone, and warns when the agent is still working", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: ENTRY }, { viewport: { width: 700, height: 600 } })
  const dialog = page.getByTestId("delete-conversation-confirm-dialog")
  await dialog.waitFor()
  const text = async () => (await dialog.textContent()) ?? ""
  assert.match(await text(), /cannot be undone/, "says it is permanent")
  assert.match(await text(), /This cannot be undone\. Files already saved in your project stay on disk\./, "two sentences: no way back, and what stays")
  assert.doesNotMatch(await text(), /Claude Code|Codex|backups/, "the long explanation is not in the window")
  if (SHOTS) await dialog.screenshot({ path: path.join(SHOTS, "delete-chat-en.png") })
  assert.doesNotMatch(await text(), /erased|permanent|for good/i, "no promise beyond what happens")
  assert.doesNotMatch(await text(), /still working/, "an idle chat gets no warning")
  await page.evaluate(() => (window as any).__working(true))
  await dialog.getByText(/still working/).waitFor()
  assert.match(await text(), /This agent is still working\. Deleting stops it\..*cannot be undone/s, "the warning comes first")
  assert.equal(await dialog.getByRole("button", { name: "Delete" }).isEnabled(), true, "the button stays usable")
  assert.deepEqual(errors, [])
})

test("the delete confirmation says the same in the reader's language", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB },
    entry: ENTRY }, { viewport: { width: 700, height: 600 } })
  const dialog = page.getByTestId("delete-conversation-confirm-dialog")
  await dialog.waitFor()
  const text = (await dialog.textContent()) ?? ""
  assert.match(text, /Nu se poate anula\. Fișierele salvate în proiect rămân pe disc\./u)
  assert.doesNotMatch(text, /Claude Code|Codex/u)
  if (SHOTS) await dialog.screenshot({ path: path.join(SHOTS, "delete-chat-ro.png") })
  assert.deepEqual(errors, [])
})
