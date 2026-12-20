import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'

const moduleUrl = new URL('../inventar-ipc.mjs', import.meta.url)
const load = () => {
  assert.ok(existsSync(moduleUrl), 'Inventarul Tauri IPC trebuie să existe.')
  return import(moduleUrl.href)
}

test('distinge aliasuri și wrapper-e reale de alte metode invoke și raportează apelurile dinamice', async () => {
  const { findInvokeCalls } = await load()
  const result = findInvokeCalls([['ui.ts', [
    'import { invoke as native } from "@tauri-apps/api/core"',
    'const internals = window.__TAURI_INTERNALS__',
    'const core = { invoke: (name, payload) => internals.invoke(name, payload) }',
    'const call = (name, payload) => core.invoke(name, {request: payload})',
    'const first = "account_state"',
    'native(first)',
    'const api = { nested: Object.freeze({ send: () => { const pending = call("account_send", {}); return pending } }) }',
    'window.__TAURI_INTERNALS__?.invoke("plugin:event|listen")',
    'const invoke = window.__TAURI_INTERNALS__?.invoke',
    'invoke(button.dataset.command)',
    'call(getCommand())',
    'unrelated.invoke("unrelated")',
    'function nested(native) { native("shadowed") }',
    '// native("comment_only")',
  ].join('\n')]])
  assert.deepEqual(result.calls.map(({ command, line, method }) => [command, line, method]), [
    ['account_state', 6, undefined], ['account_send', 7, 'nested.send'], ['plugin:event|listen', 8, undefined],
  ])
  assert.deepEqual(result.dynamic.map(({ line, expression }) => [line, expression]), [
    [10, 'button.dataset.command'], [11, 'getCommand()'],
  ])
  assert.deepEqual(result.forwarders.map(({ line }) => line), [3, 4])
})

test('intersectează comanda apelată, handlerul Tauri și definiția Rust din modulul exact', async () => {
  const { buildIpcInventory } = await load()
  const registryPath = 'native/src/lib.rs'
  const files = {
    [registryPath]: [
      '// .invoke_handler(tauri::generate_handler![old])',
      'builder.invoke_handler(tauri::generate_handler![one::load, host_bridge::send, two::wrong, one::unused])',
    ].join('\n'),
    'native/src/one.rs': '#[tauri::command]\npub fn load() {}\n#[tauri::command]\nfn unused() {}',
    'native/src/two.rs': 'fn wrong() {}',
    'native/src/other.rs': '#[tauri::command]\nfn wrong() {}',
    'native/src/host_bridge.rs': [
      'macro_rules! host_commands { ($fn_name:ident) => { #[tauri::command] pub async fn $fn_name() {} }; }',
      'host_commands! { send => ("send", HostGroup::Example), }',
    ].join('\n'),
  }
  const result = buildIpcInventory({
    registryPath, read: path => files[path],
    uiEntries: [['ui.ts', [
      'import * as core from "@tauri-apps/api/core"',
      'for (const x of [1, 2]) { core.invoke("load") }',
      'core.invoke("send"); core.invoke("wrong"); core.invoke("unregistered"); core.invoke("plugin:event|listen")',
    ].join('\n')]],
  })
  assert.deepEqual(result.rows.map(row => [row.id, row.definition.path]), [
    ['load', 'native/src/one.rs'], ['send', 'native/src/host_bridge.rs'],
  ])
  assert.deepEqual(result.unregistered.map(row => row.id), ['unregistered'])
  assert.deepEqual(result.unresolvedDefinitions.map(row => row.id), ['wrong'])
  assert.deepEqual(result.unusedRegistered.map(row => row.id), ['unused'])
  assert.deepEqual(result.plugins.map(row => row.id), ['plugin:event|listen'])
})

test('atribuie fixture-ul bridge numai metodei și comenzii dintr-un caz activ cu aserțiune', async () => {
  const { bridgeEvidence } = await load()
  const proof = {
    path: 'parity.rs', test: 'compares', exercise: 'let delta = actual()', witness: 'assert!(delta.is_empty())',
    scope: 'Comandă și payload.',
  }
  const fixture = { methods: { 'pane.open': { command: 'open', args: { request: null } } } }
  const row = { id: 'open', callers: [{ path: 'bridge.js', method: 'pane.open', line: 4 }] }
  const testSource = '#[test]\nfn compares() {\n let delta = actual();\n assert!(delta.is_empty());\n}'
  const evidence = (candidate, source = testSource, recording = fixture) =>
    bridgeEvidence(candidate, { bridgePath: 'bridge.js', fixture: recording, proof, read: () => source })
  assert.equal(evidence(row)[0].line, 2)
  assert.deepEqual(evidence({ ...row, callers: [{ ...row.callers[0], method: 'other.open' }] }), [])
  assert.deepEqual(evidence(row, testSource.replace('assert!', '// assert!')), [])
  assert.deepEqual(evidence(row, testSource.replace('#[test]', '#[test]\n#[ignore]')), [])
  assert.deepEqual(evidence(row, testSource, { methods: { 'pane.open': { command: 'open' } } }), [])
})

test('sursele reale livrează apeluri și dovezi IPC separate de HTTP', async () => {
  const { inventarIpc } = await load()
  const inventory = inventarIpc()
  const byId = new Map(inventory.rows.map(row => [row.id, row]))
  assert.equal(byId.get('pty_write').definition.path, 'desktop/src-tauri/src/host_bridge.rs')
  assert.ok(byId.get('pty_write').evidence.some(item => item.test === 'the_bridge_invokes_the_command_and_payload_the_fixture_pins'))
  assert.ok(byId.get('window_material_set').evidence.some(item => item.methods?.includes('windowMaterial.set')))
  assert.ok(inventory.dynamic.some(site => site.path.endsWith('/studio-skeleton-controls.js')))
  assert.ok(inventory.plugins.some(row => row.id === 'plugin:event|listen'))
  assert.equal(inventory.summary.total, byId.size)
})
