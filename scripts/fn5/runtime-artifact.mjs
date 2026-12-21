import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export function runtimeSourceFingerprint(root) {
  const files = []
  function visit(relative) {
    const absolute = path.join(root, relative), stat = fs.statSync(absolute)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute).sort()) if (!['target', '.git'].includes(name)) visit(path.join(relative, name))
    } else if (/\.(?:rs|toml|lock|json|js|html)$/u.test(relative)) files.push(relative)
  }
  for (const relative of ['desktop/native/rust/browser-runtime', 'desktop/native/rust/browser-cdp', 'desktop/native/rust/browser-data', 'desktop/native/rust/browser-consent', 'desktop/native/rust/browser-bootstrap', 'tests/adapters/fn5-browser-runtime', 'tests/adapters/fn5-browser-fixture.html']) visit(relative)
  const hash = createHash('sha256')
  for (const file of files.sort()) hash.update(file.replaceAll('\\', '/')).update('\0').update(fs.readFileSync(path.join(root, file))).update('\0')
  return hash.digest('hex')
}

export function recordRuntimeUnitArtifact(root, log) {
  const records = fs.readFileSync(log, 'utf8').split(/\r?\n/u).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
  const artifact = records.find(value => value.reason === 'compiler-artifact' && value.target?.name === 'codevalanche_browser_runtime' && value.profile?.test === true && value.executable)
  if (!artifact) throw new Error('Cargo did not identify the native Runtime unit-test executable.')
  const result = { executable: artifact.executable, sha256: createHash('sha256').update(fs.readFileSync(artifact.executable)).digest('hex'), sourceSha256: runtimeSourceFingerprint(root) }
  fs.mkdirSync(path.join(root, 'audit/FN-5/verification'), { recursive: true })
  fs.writeFileSync(path.join(root, 'audit/FN-5/verification/runtime-unit-artifact.json'), JSON.stringify(result, null, 2) + '\n')
  return result
}
