import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { isTestProfileName } from "./playlist.mjs"
import { promisify } from "node:util"
import { assertPlainPath } from "./report-files.mjs"
import { powershellFileCommand, POWERSHELL_BYTES_VERIFIED } from "./powershell-file-command.ts"
import { resolvePowerShellHost } from './windows-powershell-hosts.ts'

const execute = promisify(execFile)
const content = "\uFEFFPLAYLIST_T036 șț 😀\r\nquotes '\" backtick ` dollar $ semicolon ;\n\0"

/** Real local shell contract, confined to newly created directories in the dedicated test profile. */
export async function verifyPowerShellFileCommand(profileRoot: string) {
  const root = path.resolve(profileRoot)
  assert.ok(isTestProfileName(path.basename(root)))
  await assertPlainPath(root)
  const base = await assertPlainPath(path.join(root, "control", "contracts", "T036"))
  assert.ok(base.startsWith(root + path.sep))
  await fs.mkdir(base, { recursive: true })
  const results: { shell: string; major: number; verified: boolean }[] = []
  for (const expectedMajor of [5, 7] as const) {
    const shell = resolvePowerShellHost(expectedMajor, process.env, profileRoot)
    const directory = await fs.mkdtemp(path.join(base, `ps${expectedMajor} bytes `))
    await assertPlainPath(directory)
    const options = { cwd: directory, windowsHide: true, timeout: 15_000, encoding: "utf8" as const }
    const version = await execute(shell, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"], options)
    const major = Number(version.stdout.trim().split(".")[0])
    assert.equal(major, expectedMajor)
    if (major === 5) assert.match(version.stdout.trim(), /^5\.1\./u)
    const result = await execute(shell, ["-NoProfile", "-NonInteractive", "-Command", powershellFileCommand("approval.txt", content)], options)
    assert.equal(result.stdout.trim(), POWERSHELL_BYTES_VERIFIED)
    assert.equal(result.stderr.trim(), "")
    const target = await assertPlainPath(path.join(directory, "approval.txt"))
    assert.deepEqual(await fs.readFile(target), Buffer.from(content, "utf8"))
    results.push({ shell, major, verified: true })
  }
  return results
}
