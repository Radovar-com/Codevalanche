import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { CODEVALANCHE_KEYBOARD_SHORTCUTS } from '../lib/ui/keyboard-shortcuts.ts'

const modifierNames = {mod: 'CmdOrCtrl', ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift'}
const lines = CODEVALANCHE_KEYBOARD_SHORTCUTS.filter(row => row.rebind.kind === 'desktop-menu').map(row => {
  const chord = row.chords[0]
  if (!chord || row.chords.length !== 1) throw new Error(`Native menu needs one default: ${row.id}`)
  const value = [...chord.modifiers.map(modifier => modifierNames[modifier]), chord.key].join('+')
  return `        ${JSON.stringify(row.id)} => Some(${JSON.stringify(value)}),`
})
const output = `// Generated from lib/ui/keyboard-shortcuts.ts by scripts/sync-keyboard-native-defaults.mjs.\n// Run npm run shortcuts:sync after changing a native menu binding.\npub fn accelerator(row_id: &str) -> Option<&'static str> {\n    match row_id {\n${lines.join('\n')}\n        _ => None,\n    }\n}\n`
const target = new URL('../desktop/src-tauri/src/menu/keyboard_defaults.rs', import.meta.url)
if (process.argv.includes('--check')) {
  if (await fs.readFile(target, 'utf8').catch(() => '') !== output) {
    throw new Error('Native keyboard defaults are stale. Run npm run shortcuts:sync.')
  }
} else {
  await fs.writeFile(fileURLToPath(target), output)
}
