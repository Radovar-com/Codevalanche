import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { documentWithNotes, indexAfterMove, proposeMemoryMove } from "../../lib/projects/codevalancheMemoryMove.ts"

// F08: long notes go to documents by theme, word for word, only as the owner approved them.

const long = (start: string) => `${start} ${"every detail matters here ".repeat(30).trim()}.`
const index = ["# Project", "", "## Sign in & accounts", long("- 2026-12-01 [owner_decision, chat]: Keep the session"), "  second line, indented", "- short note", "## Rules", long("- Owner 3 dec 2026: Ask first"), "", "last words"].join("\r\n")

test("only long notes are proposed, each under its theme, and no word is lost", () => {
  const notes = proposeMemoryMove(index)
  assert.deepEqual(notes.map(note => note.file), ["sign-in-accounts.md", "rules-notes.md"], "never a file the app keeps itself")
  assert.ok(notes[0]!.text.endsWith("  second line, indented"))
  assert.match(notes[0]!.short, /^- 2026-12-01 \[owner_decision, chat\]: Keep the session .*… → sign-in-accounts\.md$/u)
  const after = indexAfterMove(index, [notes[0]!])
  assert.equal(after, index.replace(notes[0]!.text.replaceAll("\n", "\r\n"), notes[0]!.short))
  assert.equal(proposeMemoryMove(indexAfterMove(index, notes)).length, 0, "nothing left to move")
  const made = documentWithNotes(null, [notes[0]!])
  assert.equal(made, `# Sign in & accounts\n\n${notes[0]!.text}\n`)
  assert.equal(documentWithNotes(made, [notes[0]!]), made, "repeated, it adds nothing")
  assert.equal(documentWithNotes("Mine.\r\n", [notes[0]!]), `Mine.\r\n\r\n${notes[0]!.text.replaceAll("\n", "\r\n")}\r\n`)
  assert.deepEqual(proposeMemoryMove("- short\n\n# Only a heading"), [])
  const spaced = proposeMemoryMove(`## Sign in\n${long("- Keep it")}  `), once = documentWithNotes(null, spaced)
  assert.equal(documentWithNotes(once.trimEnd(), spaced), once.trimEnd(), "spaces at the end do not add a note twice")
  const kept = ["memory", "rules", "rules-archive", "goal", "lessons", "checks", "agents-log", "agents-notes"]
  assert.deepEqual(kept.map(name => proposeMemoryMove(`# ${name.replace("-", " ")}\n${long("- note")}`)[0]!.file), kept.map(name => `${name}-notes.md`), "every file the app writes itself")
})

test("the owner approves each note, and a stop half way loses nothing", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectsMemory as Memory} from '@/app/studio/_components/CodevalancheStudioProjectsMemory';
      import {TooltipProvider} from '@/components/ui/tooltip';
      const files=window.__files={'MEMORY.md':${JSON.stringify(index)}};window.__saves=[];window.__stale=true;const nobody=()=>{};
      const version=text=>{let n=7;for(const c of text)n=(n*31+c.codePointAt(0))>>>0;return n.toString(16).padStart(64,'0')};
      const info=name=>({name,path:'docs/project-memory/'+name,sizeBytes:files[name].length,updatedAt:'2026-12-23T10:00:00.000Z'});
      window.fetch=async(url,init)=>{url=new URL(String(url),'http://x');const q=url.searchParams;
        if(init?.method==='POST'){const b=JSON.parse(init.body);
          if(b.name==='MEMORY.md'&&window.__stale)return Response.json({ok:false,error:'projects_memory_version_stale'},{status:409});
          if(b.expectedVersion!==(files[b.name]===undefined?'absent':version(files[b.name])))return Response.json({ok:false,error:'projects_memory_version_stale'},{status:409});
          files[b.name]=b.content;window.__saves.push(b.name);return Response.json({ok:true,view:{}})}
        if(q.get('view')==='memory')return Response.json({ok:true,view:{instructions:{text:'',revision:1,maxChars:12000},index:info('MEMORY.md'),topics:Object.keys(files).filter(n=>n!=='MEMORY.md').map(info),limits:{fileBytes:262144,entries:200}}});
        if(q.get('view')==='memory_file'){const name=q.get('name');return Response.json({ok:true,view:files[name]===undefined?null:{...info(name),content:files[name],version:version(files[name])}})}
        return Response.json({ok:true,view:{text:'',bytes:0,parts:[],earlier:[]}})};
      createRoot(document.getElementById('root')).render(<TooltipProvider><Memory workspaceId="w1" conversationId="c1" enabled onAuthorizationFailure={nobody}/></TooltipProvider>);window.__ready=true;`,
  }), { viewport: { width: 420, height: 900 } })
  page.setDefaultTimeout(8_000)
  const files = () => page.evaluate(() => (window as any).__files as Record<string, string>), saves = () => page.evaluate(() => (window as any).__saves as string[])
  await page.getByRole("button", { name: "MEMORY.md" }).click()
  await page.getByTestId("memory-move").click()
  const dialog = page.getByTestId("memory-move-dialog"), notes = page.getByTestId("memory-move-note")
  assert.equal(await notes.count(), 2)
  assert.match(await dialog.innerText(), /word for word[\s\S]*only the short line/)
  assert.deepEqual(await saves(), [], "nothing is written before the approval")
  await notes.nth(1).getByRole("checkbox").press("Space")
  assert.equal(await notes.nth(1).getByRole("textbox").count(), 0)
  await notes.nth(0).getByRole("textbox").fill("- Sessions stay → sign-in-accounts.md")

  // The index changed meanwhile: said, the window stays, the index is untouched.
  await page.getByTestId("memory-move-dialog-confirm").click()
  await dialog.getByRole("alert").waitFor()
  assert.equal((await files())["MEMORY.md"], index)
  await page.evaluate(() => { (window as any).__stale = false })
  await page.getByTestId("memory-move-dialog-confirm").click()
  await dialog.waitFor({ state: "hidden" })
  const now = await files(), copy = Object.keys(now).find(name => name.startsWith("index-"))!
  assert.deepEqual((await saves()).toSorted(), ["MEMORY.md", copy, "sign-in-accounts.md"].toSorted(), "each written once, over both tries")
  assert.equal(now[copy], index)
  assert.ok(now["sign-in-accounts.md"]!.includes(proposeMemoryMove(index)[0]!.text))
  assert.ok(now["MEMORY.md"]!.includes("- Sessions stay → sign-in-accounts.md") && now["MEMORY.md"]!.includes("Ask first every detail"))
  await page.getByTestId("projects-memory-detail").getByText("Sessions stay").waitFor()
  assert.deepEqual(errors, [])
})
