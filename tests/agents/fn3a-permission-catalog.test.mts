import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { listCodevalanchePreviewMcpTools as preview } from '../../lib/desktop/codevalancheDesktopPreviewTools.ts'
import { buildCodevalancheToolSummaries as summaries } from '../../lib/desktop/codevalancheDesktopProgressiveToolDisclosure.ts'
import { catalog } from './fn3a-permission-tools.mts'

// The declarations are the independent reference, never a captured tools/list
// or the JSON embedded in the binary under test.
const actions = ['preview_start', 'preview_status', 'preview_stop']
const nativeComposition = new URL('../../desktop/src-tauri/src/native_composition/', import.meta.url)
const owner = readFileSync(new URL('agents_tools_preview.rs', nativeComposition), 'utf8')
const router = readFileSync(new URL('agents_tools.rs', nativeComposition), 'utf8')

test('the native preview fixture covers the three owner operations and the separate publisher', () => {
  const declaration = owner.match(/const TOOLS:[^=]+=\s*&\[([\s\S]*?)\r?\n\];/u)
  assert.ok(declaration, 'native preview owner declaration missing')
  assert.deepEqual([...declaration[1].matchAll(/\(\s*"([^"]+)"/gu)].map(match => match[1]), actions)
  assert.match(router, /Family::Preview if call\.tool == "vercel_publish"/u)
  assert.deepEqual(catalog.preview.map(tool => tool.name), [...actions, 'vercel_publish'])
  const declared = preview(false, true)
  assert.deepEqual(catalog.preview, [...declared.slice(0, 3), declared.at(-1)])
})

test('the Android host has its own offer and progressive summary', () => {
  assert.match(router, /if offer\.android\s*\{\s*tools\.extend\(catalog_entries\("android"\)\.cloned\(\)\)/u)
  const android = preview(true, false).find(tool => tool.name === 'android_device')
  assert.ok(android)
  assert.equal(catalog.android.length, 1)
  const native = catalog.android[0]
  assert.equal(native.name, android.name)
  assert.deepEqual(native.annotations, android.annotations)
  const props = android.inputSchema.properties
  const actions = (props.action as {enum:string[]}).enum
  assert.deepEqual(actions, ['screenshot','tap','swipe','type','key','rotate','install','launch','logs'])
  assert.deepEqual(native.inputSchema.properties.action.enum.slice(3), actions)
  assert.deepEqual(native.inputSchema, {
    ...android.inputSchema,
    properties: {
      ...props,
      action: {type:'string', enum:['start','stop','status', ...actions]},
      apk: {type:'string', maxLength:4096, description:'APK path relative to the project folder, for install.'},
      component: {type:'string', maxLength:4096, description:'package/.Activity to launch.'},
      url: {type:'string', maxLength:4096, description:'http(s) URL to open in Chrome on the device, for launch.'},
    },
  })
  assert.ok(!new Set<string>(catalog.preview.map(tool => tool.name)).has(android.name))
})

test('the fallback MCP guide uses Android summaries but keeps the publisher description intact', () => {
  // The actual TS bridge has distinct sets for listing and shortening.
  // Its fallback summary input enables Android, not the optional publisher.
  const source = readFileSync(new URL('../../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts', import.meta.url), 'utf8')
  assert.match(source, /const toolSummaries = [\s\S]*?listCodevalanchePreviewMcpTools\(true\),/u)
  const expected = summaries([
    ...catalog.computer, ...catalog.browser, ...catalog.peer, ...preview(true, false).filter(t => t.name !== 'android_device' && t.name !== 'ios_preview'), ...catalog.android, ...catalog.wake,
  ])
  assert.ok(expected.android_device)
  assert.ok(!Object.hasOwn(expected, 'vercel_publish'))
  assert.deepEqual(catalog.summaries, expected)
})

test('the web-only iOS tool stays declared in TS and cannot leak into native preview', () => {
  assert.deepEqual(preview(false, false).map(tool => tool.name), [...actions, 'ios_preview'])
  assert.deepEqual(preview(true, true).map(tool => tool.name), [...actions, 'ios_preview', 'android_device', 'vercel_publish'])
  assert.ok(!new Set<string>(catalog.preview.map(tool => tool.name)).has('ios_preview'))
  assert.match(owner, /TOOLS\.iter\(\)\.find\([^\n]+\n\s*return Err\("preview_tool_unavailable"/u)
})

test('the embedded native preview group matches every field of the independent TS definitions', () => {
  const file = new URL('../../desktop/native/rust/codevalanche-claude-permission-bridge/src/catalog.json', import.meta.url)
  const embedded = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(embedded.preview, catalog.preview)
})

test('the reference exporter has no write access to the shipped native catalog', () => {
  const source = readFileSync(new URL('./fn3a-permission-tools.mts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /catalog\.json|writeFile/u)
  assert.match(source, /process\.stdout\.write/u)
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

const crates = new URL('../../desktop/native/rust/', import.meta.url)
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
  const names = [...router.matchAll(/"(codevalanche_\w*automation\w*)" => domain\.tool_/gu)].map(match => match[1])
  assert.equal(names.length, 3)
  assert.deepEqual(catalog.automation.map(t => t.name), names)
  for (const t of catalog.automation) {
    assert.deepEqual(t.annotations, {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false})
    assert.equal(t.inputSchema.additionalProperties, false)
  }
})

test('the frozen coordinator contract agrees with both Missions declarations and dispatch', () => {
  const source = readFileSync(new URL('codevalanche-missions/src/tools.rs', crates), 'utf8')
  const names = source.match(/pub const NAMES: \[&str; 28\] = \[([\s\S]*?)\];/u)
  assert.ok(names)
  const declared = [...names[1].matchAll(/"(missions_\w+)"/gu)].map(m => m[1])
  const dispatched = [...source.slice(source.indexOf('fn dispatch(')).matchAll(/^\s*"(missions_\w+)" =>/gmu)].map(m => m[1])
  assert.equal(declared.length, 28)
  const bytes = Buffer.byteLength(JSON.stringify(catalog.missions))
  assert.ok(bytes <= 18_650, 'Coordinator tool definitions exceed 18,650 bytes: ' + bytes)
  assert.deepEqual(catalog.missions.map(t => t.name), declared)
  const embedded = JSON.parse(readFileSync(new URL('codevalanche-claude-permission-bridge/src/catalog.json', crates), 'utf8'))
  assert.deepEqual(embedded.missions, catalog.missions)
  const verify = embedded.missions.find((tool: {name: string}) => tool.name === 'missions_verify_agent')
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
