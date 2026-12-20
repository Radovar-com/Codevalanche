import { spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const WINDOWS_SYSTEM_ROOT = String.raw`C:\Windows`
const SOURCE_RELATIVE_PATH = path.join(
  "desktop",
  "native",
  "codex-job-launcher",
  "CodevalancheCodexJobLauncher.cs",
)
const EXECUTABLE_NAME = "codevalanche-codex-job-launcher.exe"

export function buildCodevalancheCodexJobLauncher(input) {
  if (process.platform !== "win32") {
    throw new Error("codevalanche-codex-job-launcher: windows_required")
  }
  const repositoryRoot = path.resolve(String(input?.repositoryRoot || ""))
  const outputRoot = path.resolve(String(input?.outputRoot || ""))
  if (!path.win32.isAbsolute(repositoryRoot) || !path.win32.isAbsolute(outputRoot)) {
    throw new Error("codevalanche-codex-job-launcher: absolute_paths_required")
  }
  const systemRoot = resolveTrustedPath(WINDOWS_SYSTEM_ROOT, "system_root_untrusted", true)
  const compilerInput = path.join(
    systemRoot,
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  )
  const compilerPath = resolveTrustedPath(compilerInput, "compiler_untrusted")
  const sourceInput = path.join(repositoryRoot, SOURCE_RELATIVE_PATH)
  const sourcePath = resolveTrustedPath(sourceInput, "source_untrusted")
  if (normalizeWindowsPath(sourcePath) !== normalizeWindowsPath(sourceInput)) {
    throw new Error("codevalanche-codex-job-launcher: source_untrusted")
  }

  mkdirSync(outputRoot, { recursive: true })
  const executablePath = path.join(outputRoot, EXECUTABLE_NAME)
  const temporaryPath = path.join(
    outputRoot,
    `${EXECUTABLE_NAME}.${process.pid}.${Date.now()}.tmp`,
  )
  rmSync(temporaryPath, { force: true })
  const result = spawnSync(compilerPath, [
    "/nologo",
    "/target:exe",
    "/platform:x64",
    "/optimize+",
    `/out:${temporaryPath}`,
    sourcePath,
  ], {
    cwd: repositoryRoot,
    env: {
      SystemRoot: systemRoot,
      SYSTEMROOT: systemRoot,
      WINDIR: systemRoot,
      PATH: path.dirname(compilerPath),
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      TEMP: process.env.TEMP || path.join(systemRoot, "Temp"),
      TMP: process.env.TMP || process.env.TEMP || path.join(systemRoot, "Temp"),
    },
    encoding: "utf8",
    windowsHide: true,
  })
  if (result.status !== 0 || !existsSync(temporaryPath)) {
    rmSync(temporaryPath, { force: true })
    const detail = String(result.stderr || result.stdout || result.error?.message || "")
      .trim()
      .slice(0, 2_000)
    throw new Error(`codevalanche-codex-job-launcher: compile_failed${detail ? `: ${detail}` : ""}`)
  }
  rmSync(executablePath, { force: true })
  renameSync(temporaryPath, executablePath)
  const executableStats = lstatSync(executablePath)
  if (!executableStats.isFile() || executableStats.isSymbolicLink()) {
    rmSync(executablePath, { force: true })
    throw new Error("codevalanche-codex-job-launcher: output_untrusted")
  }
  return {
    executablePath,
  }
}

function resolveTrustedPath(inputPath, code, allowDirectory = false) {
  let resolved
  try {
    resolved = realpathSync(inputPath)
    const stats = lstatSync(resolved)
    if (
      stats.isSymbolicLink()
      || (allowDirectory ? !stats.isDirectory() : !stats.isFile())
      || normalizeWindowsPath(resolved) !== normalizeWindowsPath(inputPath)
    ) throw new Error(code)
  } catch {
    throw new Error(`codevalanche-codex-job-launcher: ${code}`)
  }
  return resolved
}

function normalizeWindowsPath(value) {
  return path.win32.normalize(value).toLowerCase()
}

function parseCliOutputRoot(argv, repositoryRoot) {
  const index = argv.indexOf("--output-root")
  if (index < 0) return path.join(repositoryRoot, ".creator", "codex-job-launcher")
  if (!argv[index + 1] || index + 2 !== argv.length) {
    throw new Error("codevalanche-codex-job-launcher: invalid_output_root")
  }
  return path.resolve(repositoryRoot, argv[index + 1])
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null
if (invokedPath === import.meta.url) {
  if (process.platform !== "win32") {
    process.stdout.write("codevalanche-codex-job-launcher: Skipping non-Windows host\n")
  } else try {
    const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
    const result = buildCodevalancheCodexJobLauncher({
      repositoryRoot,
      outputRoot: parseCliOutputRoot(process.argv.slice(2), repositoryRoot),
    })
    process.stdout.write(`${result.executablePath}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
