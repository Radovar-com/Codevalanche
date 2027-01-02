import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * The person approves a command together with the place it runs in: the card
 * always writes that folder, also when the command's own program is inside it.
 * Only the full path of a file to write says its folder already.
 */
const CASES = [
  { id: "command", scope: "terminal.exec", folder: "C:\\proj", preview: "C:\\proj\\tools\\clean.exe .", shown: true },
  { id: "drive-root", scope: "terminal.exec", folder: "C:\\", preview: "C:\\Windows\\System32\\cmd.exe /c del a", shown: true },
  { id: "unix-root", scope: "terminal.exec", folder: "/", preview: "/usr/bin/rm -r a", shown: true },
  { id: "plugin", scope: "plugin.execute", folder: "C:\\proj", preview: "C:\\proj\\run", shown: true },
  { id: "file", scope: "fs.write", folder: "C:\\proj", preview: "C:\\proj\\src\\price.ts", shown: false },
  { id: "file-elsewhere", scope: "fs.write", folder: "C:\\proj", preview: "C:\\project\\price.ts", shown: true },
  { id: "file-relative", scope: "fs.write", folder: "C:\\proj", preview: "src\\price.ts", shown: true },
]
const ENTRY = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { ApprovalRow } from '@/app/studio/_components/CodevalancheResponseTimelineRunRows'
  const nothing = () => {}
  createRoot(document.getElementById('root')).render(<>{${JSON.stringify(CASES)}.map(one => <div key={one.id} data-testid={one.id}>
    <ApprovalRow part={{ kind:'approval', id:one.id, approvalId:one.id, scope:one.scope, scopeLabel:'', riskLabel:'', commandPreview:one.preview, cwd:one.folder }}
      pendingAction={null} onRunAction={nothing} onApproveOnce={nothing} onDeny={nothing} /></div>)}</>)
  window.__ready = true
`

test("the approval card names the folder a command runs in, also at the root of a disk", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/link": "const React=require('react'); exports.__esModule=true; exports.default=props=>React.createElement('a',props);",
      "next/navigation": "exports.useRouter=()=>({});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null;",
      mermaid: "exports.__esModule=true;exports.default={};",
    },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }, { viewport: { width: 760, height: 900 } })

  for (const one of CASES) {
    const card = page.getByTestId(one.id)
    assert.equal(await card.locator(".cv-decision-code").innerText(), one.preview, one.id)
    assert.deepEqual(await card.locator(".cv-decision-folder").allInnerTexts(), one.shown ? [one.folder] : [], one.id)
  }
  assert.deepEqual(errors, [])
})
