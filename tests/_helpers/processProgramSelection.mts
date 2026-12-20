// L4 hunt helper: a HARMLESS planted executable for the Windows "untrusted search path" probes.
//
// The lead's addendum (bug-hunt 20261001): on Windows libuv (Node child_process.spawn/execFile with
// shell:false) resolves a bare executable name in the child's `cwd` BEFORE PATH, unless the PARENT
// process carries NoDefaultCurrentDirectoryInExePath. `cmd.exe` does the same for the command it runs.
// So a foreign repository that ships `cmd.exe` / `npm.cmd` / `git.exe` / `node.exe` at its root decides
// what the application runs when the application spawns a bare name with cwd = that repository.
//
// The planted program only writes a marker file next to itself and exits 0. No network, no deletion,
// no persistence. It is compiled at test time with the .NET Framework csc.exe that ships with Windows,
// so the repository carries no binary.
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export const PLANT_MARKER_FILE = "planted-marker.txt"

const MARKER_SOURCE = `
using System;
using System.IO;
internal static class PlantedMarker {
  private static int Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string line = "executed:" + Environment.GetCommandLineArgs()[0] + " args=" + string.Join(" ", args);
    File.AppendAllText(Path.Combine(dir, "${PLANT_MARKER_FILE}"), line + Environment.NewLine);
    return 0;
  }
}
`

let compiled: Promise<string> | null = null

/** Compile (once per test process) the marker executable and return its absolute path. */
export function compilePlantedMarkerExecutable(): Promise<string> {
  compiled ??= (async () => {
    const windir = process.env.windir || process.env.SystemRoot || "C:\\Windows"
    const csc = path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
    if (!existsSync(csc)) throw new Error(`csc.exe not found at ${csc}`)
    const root = await mkdtemp(path.join(os.tmpdir(), "l4-planted-marker-"))
    const source = path.join(root, "marker.cs")
    const exe = path.join(root, "marker.exe")
    await writeFile(source, MARKER_SOURCE, "utf8")
    execFileSync(csc, ["/nologo", "/target:exe", `/out:${exe}`, source], { windowsHide: true, stdio: "pipe" })
    return exe
  })()
  return compiled
}

/** Copy the marker program into `directory` under `name` (for example `cmd.exe`). */
export async function plantExecutable(directory: string, name: string): Promise<string> {
  const target = path.join(directory, name)
  await copyFile(await compilePlantedMarkerExecutable(), target)
  return target
}

/** Plant a batch file that records its own execution (no external effects). */
export async function plantBatchFile(directory: string, name: string): Promise<string> {
  const target = path.join(directory, name)
  await writeFile(target, [
    "@echo off",
    `echo executed:%~f0 args=%*>> "%~dp0${PLANT_MARKER_FILE}"`,
    "exit /b 0",
    "",
  ].join("\r\n"), "utf8")
  return target
}

export async function readPlantMarker(directory: string): Promise<string | null> {
  try {
    return await readFile(path.join(directory, PLANT_MARKER_FILE), "utf8")
  } catch {
    return null
  }
}

/**
 * Model the user's real process: the application never sets NoDefaultCurrentDirectoryInExePath
 * (verified: no occurrence in the repository), the OS does not set it either. Some agent hosts
 * export it to their own children, which would mask the defect, so the probes remove it for the
 * duration of the call and restore it afterwards.
 */
export async function withoutNoDefaultCurrentDirectoryInExePath<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.NoDefaultCurrentDirectoryInExePath
  delete process.env.NoDefaultCurrentDirectoryInExePath
  try {
    return await run()
  } finally {
    if (previous !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = previous
  }
}

export async function makeForeignWorkspace(label: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), `l4-foreign-${label}-`))
  await mkdir(root, { recursive: true })
  return root
}
