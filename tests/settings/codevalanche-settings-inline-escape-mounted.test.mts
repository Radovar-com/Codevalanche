import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"

/** The Escape handler the real Settings dialog passes to its content, if it passes one. */
function settingsDialogEscape() {
  const source = readFileSync(new URL("../../app/studio/_components/CodevalancheStudioSettingsDialog.tsx", import.meta.url), "utf8")
  const content = /data-testid=\{PLAYLIST_TEST_IDS\.settingsDialog\}([\s\S]+?)onCloseAutoFocus/u.exec(source)?.[1]
  assert.ok(content)
  const name = /onEscapeKeyDown=\{(\w+)\}/u.exec(content)?.[1]
  const from = name ? new RegExp(`import \\{ ${name} \\} from ("[^"]+")`, "u").exec(source)?.[1] : null
  return name && from ? { attribute: `onEscapeKeyDown={${name}}`, imports: `import {${name}} from ${from};` } : { attribute: "", imports: "" }
}

test("Escape in a Settings edit cancels only that edit; the next Escape closes Settings", async t => {
  const { attribute, imports } = settingsDialogEscape()
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';${imports}
    import {Dialog,DialogContent,DialogTitle} from '@/components/ui/dialog';
    import {CodevalancheKeyboardShortcutRecorder as Recorder} from '@/app/studio/settings/_components/CodevalancheKeyboardShortcutRecorder';
    import {CodevalancheDesktopQuickAskSettingsCard as QuickAsk} from '@/app/studio/settings/_components/CodevalancheDesktopQuickAskSettingsCard';
    import {AiConnectionActionFields as Fields} from '@/app/studio/settings/_components/AiConnectionFields';
    window.fetch=()=>new Promise(()=>{});const none=()=>{};
    function App(){
      const[open,setOpen]=React.useState(true);const[edit,setEdit]=React.useState('');window.__edit=value=>{setOpen(true);setEdit(value)};
      const cancel=()=>setEdit('');
      return <Dialog open={open} onOpenChange={setOpen}><DialogContent showCloseButton={false} aria-describedby={undefined} ${attribute}>
        <DialogTitle>Settings</DialogTitle><button>Other</button>
        {edit==='recorder'?<div data-testid="editing"><Recorder platform="windows" chord={null} label="keys" onCapture={none} onRejected={none} onCommit={none} onCancel={cancel}/></div>:null}
        {edit==='name'?<div data-testid="editing"><Fields inlineName action={{id:'rename',input:'name',label:'Rename'}} onSubmit={none} onCancel={cancel}/></div>:null}
        <QuickAsk settings={{enabled:true,shortcut:'Ctrl+Shift+Space'}} disabled={false} onChange={none}/>
      </DialogContent></Dialog>;}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
  ` })
  t.after(() => assert.deepEqual(errors, []))
  const dialog = page.getByRole("dialog")
  for (const edit of ["recorder", "name"]) {
    await page.evaluate(value => (window as any).__edit(value), edit)
    await page.locator('[data-testid="editing"] :focus').waitFor()
    await page.keyboard.press("Escape")
    await page.getByTestId("editing").waitFor({ state: "detached" })
    await settled(page)
    assert.equal(await dialog.count(), 1, `${edit}: Settings stays open`)
  }
  const change = page.locator('button[aria-pressed]')
  await change.click()
  assert.equal(await change.getAttribute("aria-pressed"), "true")
  await page.keyboard.press("Escape")
  await settled(page)
  assert.equal(await dialog.count(), 1, "quick ask: Settings stays open")
  assert.equal(await change.getAttribute("aria-pressed"), "false")
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "detached" })
})
