import { test, expect } from "../fixtures/installed"
import { runEnvironment } from "../lib/report-files.mjs"
import { verifyPowerShellFileCommand } from "../lib/powershell-file-contract"

test("T036 @P2 — Comanda de aprobare scrie exact octeții în PowerShell 5.1 și 7", async ({}, info) => {
  info.annotations.push({ type: "expected", description: "Aceeași comandă scrie și verifică octeții de probă în ambele versiuni PowerShell, în profilul privat." })
  const results = await verifyPowerShellFileCommand(runEnvironment().profileRoot)
  expect(results.map(row => row.major)).toEqual([5, 7])
  expect(results.every(row => row.verified)).toBe(true)
  info.annotations.push({ type: "observed", description: "PowerShell 5.1 și 7 au executat aceeași comandă, au emis confirmarea fixă și au păstrat exact octeții UTF-8 de probă." })
})
