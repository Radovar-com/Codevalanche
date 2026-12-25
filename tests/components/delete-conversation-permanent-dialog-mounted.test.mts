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
// 24 Nov 2026: it promises only what happens. The chat leaves Codevalanche's own history,
// and of the session files Claude Code and Codex saved, only those Codevalanche can prove are its own
// (codevalanche-conversations archive/cli_copies.rs). A shared history or an old backup may keep the chat.
test("the delete confirmation says it cannot be undone, and warns when the agent is still working", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: ENTRY }, { viewport: { width: 700, height: 600 } })
  const dialog = page.getByTestId("delete-conversation-confirm-dialog")
  await dialog.waitFor()
  const text = async () => (await dialog.textContent()) ?? ""
  assert.match(await text(), /cannot be undone/, "says it is permanent")
  assert.match(await text(), /messages and attachments are removed from Codevalanche's own history/)
  assert.match(await text(), /deletes only the local copies of Claude Code and Codex sessions it can identify as its own\. External histories and older backups may still contain deleted chats\./, "says what else goes, and what may stay")
  assert.doesNotMatch(await text(), /keep their own record/, "the tools' own copies are deleted now")
  assert.doesNotMatch(await text(), /are removed from this computer too/, "a session file Codevalanche does not own stays")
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
  assert.match(text, /sunt scoase din istoricul propriu al Codevalanche\. Nu se poate anula\./u)
  assert.match(text, /șterge doar copiile locale ale sesiunilor Claude Code și Codex pe care le poate identifica drept proprii\. Istoricul extern și copiile de siguranță mai vechi pot păstra conversațiile șterse\./u)
  if (SHOTS) await dialog.screenshot({ path: path.join(SHOTS, "delete-chat-ro.png") })
  assert.deepEqual(errors, [])
})
