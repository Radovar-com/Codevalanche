import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

type Tool = {
  name: string, description: string, annotations: Record<string, boolean>
  inputSchema: { type: string, properties: Record<string, any>, required?: string[], additionalProperties?: boolean }
}
const crates = new URL('../../desktop/native/rust/', import.meta.url)
const json = (url: URL) => JSON.parse(readFileSync(url, 'utf8'))
/** What the native bridge offers an agent: the one catalog, checked here against its native owners. */
const catalog = json(new URL('codevalanche-claude-permission-bridge/src/catalog.json', crates)) as
  Record<'computer' | 'browser' | 'peer' | 'preview' | 'android' | 'wake' | 'automation' | 'supabase' | 'missions' | 'pages' | 'reactions', Tool[]>
  & { summaries: Record<string, string>, guide: Tool }
const frozen = (name: string) => json(new URL('../fixtures/' + name, import.meta.url)) as Tool[]
const actions = ['preview_start', 'preview_status', 'preview_stop']
const nativeComposition = new URL('../../desktop/src-tauri/src/native_composition/', import.meta.url)
const owner = readFileSync(new URL('agents_tools_preview.rs', nativeComposition), 'utf8')
const router = ['agents_tools.rs', 'agents_tools_calls.rs'].map(file => readFileSync(new URL(file, nativeComposition), 'utf8')).join('\n')

test('the native preview fixture covers the three owner operations and the separate publisher', () => {
  const declaration = owner.match(/const TOOLS:[^=]+=\s*&\[([\s\S]*?)\r?\n\];/u)
  assert.ok(declaration, 'native preview owner declaration missing')
  assert.deepEqual([...declaration[1].matchAll(/\(\s*"([^"]+)"/gu)].map(match => match[1]), actions)
  assert.match(router, /Family::Preview if call\.tool == "vercel_publish"/u)
  assert.deepEqual(catalog.preview.map(tool => tool.name), [...actions, 'vercel_publish'])
})

test('the Android host has its own offer and progressive summary', () => {
  assert.match(router, /if offer\.android\s*\{\s*tools\.extend\(catalog_entries\("android"\)\.cloned\(\)\)/u)
  assert.equal(catalog.android.length, 1)
  const native = catalog.android[0]
  assert.equal(native.name, 'android_device')
  assert.deepEqual(native.inputSchema.properties.action.enum,
    ['start','stop','status','screenshot','tap','swipe','type','key','rotate','install','launch','logs'])
  assert.deepEqual(native.inputSchema.required, ['action'])
  assert.equal(native.inputSchema.additionalProperties, false)
  assert.deepEqual([native.inputSchema.properties.apk, native.inputSchema.properties.component, native.inputSchema.properties.url], [
    {type:'string', maxLength:4096, description:'APK path relative to the project folder, for install.'},
    {type:'string', maxLength:4096, description:'package/.Activity to launch.'},
    {type:'string', maxLength:4096, description:'http(s) URL to open in Chrome on the device, for launch.'},
  ])
  assert.ok(!new Set<string>(catalog.preview.map(tool => tool.name)).has(native.name))
})

test('a shortened description keeps the first sentence of a tool that is offered, and the publisher keeps its full text', () => {
  const offered = new Map(Object.values(catalog).filter(Array.isArray).flat().map((tool: Tool) => [tool.name, tool.description]))
  for (const [name, summary] of Object.entries(catalog.summaries)) {
    const full = offered.get(name)
    assert.ok(full, 'a summary of a tool nobody offers: ' + name)
    assert.ok(summary.length < full.length, name)
    assert.ok(full.startsWith(summary.split(/[.;:?…]/u)[0]), name)
  }
  assert.ok(catalog.summaries.android_device)
  assert.ok(!Object.hasOwn(catalog.summaries, 'vercel_publish'))
})

test('the web-only iOS tool cannot leak into native preview', () => {
  assert.ok(!Object.values(catalog).filter(Array.isArray).flat().some((tool: Tool) => tool.name === 'ios_preview'))
  assert.match(owner, /TOOLS\.iter\(\)\.find\([^\n]+\n\s*return Err\("preview_tool_unavailable"/u)
})

test('the page and board tools keep their frozen fields and words', () => {
  assert.deepEqual(catalog.pages, frozen('fn3a-pages.json'))
})

test('the project step belongs to the peer host and uses the Missions bounds', () => {
  const steps = readFileSync(new URL('../../desktop/native/rust/codevalanche-missions/src/steps.rs', import.meta.url), 'utf8')
  const peer = readFileSync(new URL('agents_tools_peer.rs', nativeComposition), 'utf8')
  assert.match(peer, /if call\.tool == codevalanche_missions::steps::STEP_TOOL\s*\{\s*return Ok\(step_done\(call\)\)/u)
  assert.match(steps, /STEP_TOOL: &str = "codevalanche_step_done"/u)
  assert.match(steps, /STEPS_MAX: usize = 12/u)
  const tool = catalog.peer.find(t => t.name === 'codevalanche_step_done')
  assert.ok(tool)
  assert.deepEqual(tool.inputSchema, {
    type: 'object', additionalProperties: false, required: ['step'],
    properties: { step: { type: 'integer', minimum: 1, maximum: 12 }, done: { type: 'boolean' } },
  })
  assert.equal(tool.annotations?.readOnlyHint, false)
  assert.ok(catalog.summaries.codevalanche_step_done)
})

test('native Android supports exactly the device owner actions without granting web lifecycle operations', () => {
  const agent = readFileSync(new URL('codevalanche-device-preview/src/android/agent.rs', crates), 'utf8')
  const actions = agent.match(/pub const ACTIONS:[^=]+= &\[(.*?)\];/u)
  assert.ok(actions)
  const supported = JSON.parse('[' + actions[1] + ']')
  assert.deepEqual(supported.slice(0, 3), ['start', 'stop', 'status'])
  assert.deepEqual(catalog.android[0].inputSchema.properties.action.enum, supported)
  assert.match(catalog.android[0].description, /never download SDK packages or accept licences yourself/u)
})

test('only the three read-only workspace automation operations are offered', () => {
  const calls = readFileSync(new URL('agents_tools_calls.rs', nativeComposition), 'utf8')
  const names = [...calls.matchAll(/"(codevalanche_\w*automation\w*)" => domain\.tool_/gu)].map(match => match[1])
  assert.equal(names.length, 3)
  assert.deepEqual(catalog.automation.map(t => t.name), names)
  for (const t of catalog.automation) {
    assert.deepEqual(t.annotations, {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false})
    assert.equal(t.inputSchema.additionalProperties, false)
  }
})

test('the frozen coordinator contract agrees with both Missions declarations and dispatch', () => {
  const source = readFileSync(new URL('codevalanche-missions/src/tools.rs', crates), 'utf8')
  const names = source.match(/pub const NAMES: \[&str; 29\] = \[([\s\S]*?)\];/u)
  assert.ok(names)
  const declared = [...names[1].matchAll(/"(missions_\w+)"/gu)].map(m => m[1])
  const dispatched = [...source.slice(source.indexOf('fn dispatch(')).matchAll(/^\s*"(missions_\w+)" =>/gmu)].map(m => m[1])
  assert.equal(declared.length, 29)
  const bytes = Buffer.byteLength(JSON.stringify(catalog.missions))
  assert.ok(bytes <= 18_650, 'Coordinator tool definitions exceed 18,650 bytes: ' + bytes)
  assert.deepEqual(catalog.missions.map(t => t.name), declared)
  assert.deepEqual(catalog.missions, json(new URL('../fixtures/fn3a-missions.json', import.meta.url)))
  const verify = catalog.missions.find(tool => tool.name === 'missions_verify_agent')!
  const shell = verify.inputSchema.properties.check.properties.command.description
  assert.match(shell, /Git Bash.*cmd/u)
  assert.match(shell, /PowerShell explicitly/u)
  assert.deepEqual(dispatched.sort(), [...declared].sort())
  for (const {inputSchema} of catalog.missions) {
    assert.equal(inputSchema.type, 'object')
    assert.equal(inputSchema.additionalProperties, false)
    for (const key of inputSchema.required ?? []) assert.ok(Object.hasOwn(inputSchema.properties, key))
  }
  for (const [name, rule] of Object.entries({
    missions_verify_agent: 'never pushes', missions_read_agent: 'never estimate',
    missions_propose_routine: 'never creates an automation', missions_open_pr: 'extra permission card',
    missions_ask_owner: 'does not expire',
    missions_answer_agent: 'Only the owner handles approvals and forms',
  })) assert.ok(catalog.missions.find(t => t.name === name)?.description.includes(rule), name)
  const description = (name:string) => catalog.missions.find(tool => tool.name === name)!.description
  assert.match(description('missions_ask_owner'), /grants no other approval/u)
  assert.match(description('missions_open_pr'), /Delivery does not confirm publication/u)
  assert.match(description('missions_propose_routine'), /granting no approvals\. It never creates an automation/u)
})

test('task suggestions accept only a short title and sentence and cannot start work', () => {
  assert.deepEqual(catalog.reactions.map(tool => tool.name), ['codevalanche_react', 'codevalanche_suggest_task'])
  const [reaction, suggestion] = catalog.reactions
  assert.deepEqual(reaction.inputSchema, {
    type: 'object', properties: { emoji: { type: 'string', enum: ['like', 'heart', 'celebrate', 'eyes', 'laugh', 'thanks', 'fire'] } },
    required: ['emoji'], additionalProperties: false,
  })
  assert.deepEqual([suggestion.inputSchema.properties.title.maxLength, suggestion.inputSchema.properties.sentence.maxLength], [54, 160])
  assert.deepEqual(suggestion.inputSchema.required, ['title', 'sentence'])
  assert.equal(suggestion.inputSchema.additionalProperties, false)
  assert.equal(suggestion.annotations.readOnlyHint, true)
  assert.match(suggestion.description, /at most three/u)
})
