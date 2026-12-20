import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { inventory, scanScreenStates } from '../../scripts/astra77-screen-inventory.mjs'
import { assertReviewedScreenStates, type ScreenStateExclusion } from './guard-policy.mts'
for(const [name,source] of Object.entries({
 'aliased Lucide spinner':'import { LoaderCircle as Busy } from "lucide-react"; const C=()=> <Busy />',
 'conditional animation':'const C=()=> <svg className={pending ? "animate-spin" : ""} />',
 'handwritten literal empty':'const C=()=> <p>No results here.</p>',
 'localized empty':'const C=()=> <div>{t("new.panel.empty")}</div>',
 'dynamic empty copy':'const C=()=> <p>{input.emptyMessage}</p>',
}))test('guardian detects '+name,()=>assert.ok(scanScreenStates('app/studio/new.tsx',source).some(r=>r.kinds.includes('spinner')||r.kinds.includes('empty'))))
test('new files use shared states; imported shared states are accepted',()=>assert.deepEqual(scanScreenStates('app/studio/new.tsx','import { EmptyState as Nothing } from "@/components/ui/screen-states";const C=()=> <Nothing message="No items" actionLabel="Create" onAction={create} />').filter(r=>r.kinds.includes('empty')),[]))
const animationCounterproofs = [
 { name: 'a nested icon to its JSX node', kind: 'spinner', tags: ['Loader2'],
  source: 'const View = () => <ActivityRow icon={<Loader2 className="animate-spin"/>}/>;' },
 { name: 'conditional animation on a leaf', kind: 'spinner', tags: ['RefreshCw'],
  source: 'const View = () => <RefreshCw className={"size-sm" + (loading ? " motion-safe:animate-spin" : "")}/>;' },
 { name: 'a handwritten empty row', kind: 'empty', tags: ['p'],
  source: 'const View = () => <p>{t("webRemote.noBrowsers")}</p>;' },
 { name: 'independent parent animation and child spinner', kind: 'spinner', tags: ['ActivityRow', 'Busy'],
  source: 'import { Spinner as Busy } from "lib"; const View = () => <ActivityRow className="animate-spin" icon={<Busy/>}/>;' },
 { name: 'direct, conditional and fragment icon slots', kind: 'spinner', tags: ['Loader2', 'Loader2', 'Loader2'],
  source: `const View = () => <>
   <ActivityRow icon={<Loader2 className="animate-spin"/>}/>
   <ActivityRow icon={active ? <Loader2 className="animate-spin"/> : null}/>
   <ActivityRow icon={<><Loader2 className="animate-spin"/></>}/>
  </>;` },
]
for (const { name, kind, tags, source } of animationCounterproofs) {
 test('guardian attributes ' + name, () => {
  const file = 'app/studio/new.tsx'
  const rows = scanScreenStates(file, source)
  assert.deepEqual(rows.filter(row => row.kinds.includes(kind)).map(row => row.tag), tags)
  assert.throws(() => assertReviewedScreenStates(rows, {}, []), assert.AssertionError)
 })
}
test('Studio has no handwritten list empty or spinner presentations beyond exact reviewed exclusions',()=>{
 const protectedFiles=JSON.parse(fs.readFileSync('tests/astra77/protected.json','utf8'))
 const exclusions=JSON.parse(fs.readFileSync('tests/astra77/state-exclusions.json','utf8')) as ScreenStateExclusion[]
 // The inventory walks app/studio with path.join, so on Windows its rows carry backslashes;
 // the reviewed manifests are keyed by repo-relative '/' paths.
 assertReviewedScreenStates(inventory().map(row=>({...row,file:row.file.split(path.sep).join('/')})),protectedFiles,exclusions)
})
test('guardian detects arbitrary handwritten copy in a zero-length branch',()=>{
 assert.ok(scanScreenStates('new.tsx','const C=()=> rows.length === 0 ? <p>Start by creating a row.</p> : rows.map(render)').some(r=>r.kinds.includes('empty')))
})
test('guardian includes a new untracked TSX file before git add',async t=>{
 const os=await import('node:os');const path=await import('node:path');const {studioFiles}=await import('../../scripts/astra77-screen-inventory.mjs')
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'screen-guard-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const file=path.join(dir,'NewPanel.tsx');fs.writeFileSync(file,'export const C=()=> <p>No items here.</p>')
 assert.ok(studioFiles(dir).includes(file))
})
