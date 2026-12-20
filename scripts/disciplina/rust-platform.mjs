/** Run from the repository root. Only decrease the reviewed per-file limits. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const remaining = process.argv.includes('--inventory') ? {} : JSON.parse(readFileSync(new URL('./rust-platform-exceptions.json', import.meta.url)));
const found = {};
const decisions = /\bcfg!?\s*\([^)]*(?:\bwindows\b|target_os\s*=\s*"windows")|\bCommand::new\(\s*"(?:powershell|cmd|explorer|open|xdg-open)(?:\.exe)?"\s*\)|\bstd::os::windows\b|\.creation_flags\(/g;
function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      if (!/^(tests|examples|benches|target|vendor|node_modules|gen|resources|\.next)$/.test(entry.name)
        && file !== 'desktop/native/rust/codevalanche-platform') scan(file);
    } else if (entry.isFile() && file.endsWith('.rs') && file.includes('/src/') && !/(?:^|[_/])tests?(?:_|\.rs$)/.test(file)) {
      // Count inline tests too: they can include platform-specific launchers.
      const source = readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');
      const count = source.match(decisions)?.length ?? 0;
      if (count) found[file] = count;
    }
  }
}
for (const path of ['desktop/native/rust', 'desktop/domains', 'desktop/src-tauri/src']) scan(path);
if (process.argv.includes('--inventory')) {
  console.log(JSON.stringify(Object.fromEntries(Object.entries(found).sort(([a],[b]) => a < b ? -1 : 1)), null, 2));
} else {
  for (const [file, count] of Object.entries(found)) {
    if (count > (remaining[file] ?? 0)) {
      console.error(file, count, 'platform references, allowed', remaining[file] ?? 0);
      process.exitCode = 1;
    }
  }
  console.log(Object.keys(found).length, 'files with remaining platform references');
}
