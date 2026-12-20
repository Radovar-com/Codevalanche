import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
const source = new URL('../../desktop/native/rust/codevalanche-conversations/src/imports/', import.meta.url)
test('FN4 import owns native source/state/sink/watch modules', () => {
  for (const name of ['mod.rs','state.rs','sources.rs','claude.rs','codex.rs','cursor.rs','sink.rs','autosync.rs']) assert.ok(existsSync(new URL(name, source)), `native import module missing: ${name}`)
})
test('FN4 reuses the existing native import engine and has no Node product call', () => {
  const text = readFileSync(new URL('mod.rs', source),'utf8')
  assert.match(text,/engine::run_source|run_source\(/)
  assert.match(text,/import_file_source/)
  assert.doesNotMatch(text,/Command::new|node\.exe|NodeImportSink/)
})
