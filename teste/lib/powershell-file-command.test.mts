import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import { powershellFileCommand } from "./powershell-file-command.ts"
import { verifyPowerShellFileCommand } from "./powershell-file-contract.ts"

test("T036: only declared test filenames enter the PowerShell command", () => {
  for (const name of ["approval.txt", "mode-ask.txt", "mode-full.txt"]) {
    const command = powershellFileCommand(name, "PLAYLIST_TEST_ONLY\n")
    assert.doesNotMatch(command, /[$`]/u)
    assert.doesNotMatch(command, /node -e|writeFileSync/u)
  }
  for (const name of ["../approval.txt", "C:\\approval.txt", "approval.txt'; exit; '", "CON", "unlisted.txt"]) {
    assert.throws(() => powershellFileCommand(name, "PLAYLIST_TEST_ONLY\n"))
  }
})

test("queue, first-send and restarted approval scenarios admit only their exact declared filenames", () => {
  for (const name of ["hold-T117.txt", "hold-T118.txt", "hold-T119.txt", "hold-T120.txt", "t202.txt", "t225-allow.txt", "t225-deny.txt", "t226-allow.txt", "t226-deny.txt"]) {
    const command = powershellFileCommand(name, "TEST_șț\r\n")
    assert.ok(command.includes(`ProviderPath,'${name}'`))
    assert.doesNotMatch(command, /[$`]/u)
  }
  for (const name of ["hold-T121.txt", "t227-allow.txt", "../hold-T117.txt", "hold-T117.txt'; exit; '"]) {
    assert.throws(() => powershellFileCommand(name, "TEST\n"))
  }
})

test("T036: actual PowerShell 5.1 and 7 write and verify the exact UTF-8 test bytes", async () => {
  const settings = JSON.parse(await fs.readFile(new URL("../local-settings.json", import.meta.url), "utf8"))
  const results = await verifyPowerShellFileCommand(settings.profileRoot)
  assert.deepEqual(results.map(row => row.major), [5, 7])
  assert.ok(results.every(row => row.verified))
})
