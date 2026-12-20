/**
 * Spawns a third-party Windows tool and NOTHING else.
 *
 * This file imports no Codevalanche code, resolves no Codevalanche path and writes no
 * file. Whatever appears in the poisoned ambient directories after it runs was
 * therefore created by the operating system's own tooling, not by this
 * repository — and that is the whole point.
 *
 * It exists because the residue detector cannot tell who wrote a file, only
 * that it appeared. `powershell.exe -NoProfile -NonInteractive` creates
 * %USERPROFILE%\AppData\Roaming and %LOCALAPPDATA%\Microsoft\Windows\Caches on
 * startup whether or not anything asked it to, so every Codevalanche test that
 * shells out to PowerShell looks like a leak. Measured on this machine: those
 * five directories appear with zero Codevalanche code in the process.
 *
 * The pin uses this to DERIVE its tool-noise exemption instead of asserting it.
 * An exemption written from belief drifts; one that must match what a bare
 * spawn actually produces cannot quietly grow to cover a real defect, because
 * this probe never produces a real defect's shape.
 */
import { execFileSync } from "node:child_process"

if (process.platform === "win32") {
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
      stdio: "ignore",
      timeout: 60_000,
    })
  } catch {
    // A machine without powershell.exe on PATH produces no tool residue, which
    // the pin reads as "nothing to exempt" — never as a licence to exempt more.
  }
}
