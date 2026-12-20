import fs from "node:fs/promises"

import { resolveCodevalancheAbsoluteExecutableOnPath } from "../../desktop/codevalancheWindowsExecutablePaths.ts"
import type { WorkspaceCommand } from "./workspaceCommandRunner.ts"
import { resolveWorkspaceFilePath } from "./workspaceStoreFileTree.ts"
import { isCodevalancheWorkspaceGeneratedDirectoryName } from "./workspaceGeneratedArtifactPolicy.ts"


const MAX_STACK_SCAN_FILES = 2_000

const STACK_VERIFICATION_CHECK_IDS = new Set([
  "cpp_verification",
  "node_test",
  "go_test",
  "cargo_test",
  "python_compile",
  "python_pytest",
  "shell_verification",
  "swift_test",
  "dart_test",
  "flutter_test",
])

type CodevalancheWorkspaceStackVerificationCommand = {
  id: string
  label: string
  displayCommand: string
  localCommand: WorkspaceCommand | null
  sandboxCommand: string
  timeoutMs: number
  missingToolSummary: string
}

export type CodevalancheWorkspaceStackVerificationPlan = {
  detectedStacks: string[]
  commands: CodevalancheWorkspaceStackVerificationCommand[]
  unsupportedStacks: string[]
}

export async function detectCodevalancheWorkspaceStackVerificationPlan(
  workspaceRoot: string,
): Promise<CodevalancheWorkspaceStackVerificationPlan> {
  const files = await collectWorkspaceFilePaths(workspaceRoot)
  const fileSet = new Set(files)
  const commands: CodevalancheWorkspaceStackVerificationCommand[] = []
  const detectedStacks: string[] = []
  const unsupportedStacks: string[] = []

  if (fileSet.has("index.html")) {
    detectedStacks.push("static_web")
  }

  if (hasCppEvidence(fileSet, files)) {
    detectedStacks.push("c_cpp")
    unsupportedStacks.push("c_cpp")
  }

  if (hasShellEvidence(files)) {
    detectedStacks.push("shell")
    const script = buildShellcheckScript()
    commands.push(stackCommand({
      id: "shell_verification",
      label: "Shell verification",
      command: ["node", "-e", script],
      displayCommand: `node -e ${JSON.stringify(script)}`,
      timeoutMs: 180_000,
      missingToolSummary: "ShellCheck is not available in this environment; shell verification was skipped.",
    }))
  }

  const packageJson = fileSet.has("package.json")
    ? await readPackageJson(workspaceRoot, "package.json")
    : null
  if (packageJson && typeof packageJson.scripts?.test === "string") {
    detectedStacks.push("node")
    commands.push(stackCommand({
      id: "node_test",
      label: "Node tests",
      command: ["npm", "test"],
      timeoutMs: 180_000,
      missingToolSummary: "Node/npm is not available in this environment; Node test verification was skipped.",
    }))
  }

  if (fileSet.has("go.mod") || files.some((file) => file.endsWith(".go"))) {
    detectedStacks.push("go")
    commands.push(stackCommand({
      id: "go_test",
      label: "Go tests",
      command: ["go", "test", "./..."],
      timeoutMs: 180_000,
      missingToolSummary: "Go toolchain is not available in this environment; Go verification was skipped.",
    }))
  }

  if (fileSet.has("Cargo.toml")) {
    detectedStacks.push("rust")
    commands.push(stackCommand({
      id: "cargo_test",
      label: "Rust tests",
      command: ["cargo", "test", "--all"],
      timeoutMs: 240_000,
      missingToolSummary: "Rust Cargo toolchain is not available in this environment; Rust verification was skipped.",
    }))
  }

  const hasPythonEvidence =
    fileSet.has("pyproject.toml") ||
    fileSet.has("requirements.txt") ||
    fileSet.has("setup.py") ||
    fileSet.has("setup.cfg") ||
    fileSet.has("pytest.ini") ||
    fileSet.has("tox.ini") ||
    files.some((file) => file.endsWith(".py"))
  if (hasPythonEvidence) {
    detectedStacks.push("python")
    commands.push(stackCommand({
      id: "python_compile",
      label: "Python compile",
      command: [resolvePythonBinary(), "-m", "compileall", "."],
      sandboxCommand: "python3 -m compileall .",
      timeoutMs: 120_000,
      missingToolSummary: "Python is not available in this environment; Python verification was skipped.",
    }))
  }

  if (await hasPytestEvidence(workspaceRoot, fileSet)) {
    commands.push(stackCommand({
      id: "python_pytest",
      label: "Python tests",
      command: [resolvePythonBinary(), "-m", "pytest"],
      sandboxCommand: "python3 -m pytest",
      timeoutMs: 180_000,
      missingToolSummary: "Pytest is not available in this environment; Python test verification was skipped.",
    }))
  }

  if (fileSet.has("Package.swift")) {
    detectedStacks.push("swift")
    commands.push(stackCommand({
      id: "swift_test",
      label: "Swift tests",
      command: ["swift", "test"],
      timeoutMs: 240_000,
      missingToolSummary: "Swift toolchain is not available in this environment; Swift verification was skipped.",
    }))
  }

  if (fileSet.has("pubspec.yaml")) {
    const pubspec = await readSmallTextFile(workspaceRoot, "pubspec.yaml")
    const isFlutter = /^\s*flutter\s*:/m.test(pubspec)
    detectedStacks.push(isFlutter ? "flutter" : "dart")
    commands.push(stackCommand({
      id: isFlutter ? "flutter_test" : "dart_test",
      label: isFlutter ? "Flutter tests" : "Dart tests",
      command: [isFlutter ? "flutter" : "dart", "test"],
      timeoutMs: 240_000,
      missingToolSummary: `${isFlutter ? "Flutter" : "Dart"} toolchain is not available in this environment; ${isFlutter ? "Flutter" : "Dart"} verification was skipped.`,
    }))
  }

  return {
    detectedStacks: [...new Set(detectedStacks)],
    commands,
    unsupportedStacks: [...new Set(unsupportedStacks)],
  }
}

export function isCodevalancheWorkspaceStackVerificationCheckId(id: string) {
  return STACK_VERIFICATION_CHECK_IDS.has(id)
}

function stackCommand(input: {
  id: string
  label: string
  command: WorkspaceCommand
  displayCommand?: string
  sandboxCommand?: string
  timeoutMs: number
  missingToolSummary: string
}): CodevalancheWorkspaceStackVerificationCommand {
  const displayCommand = input.displayCommand ?? input.command.join(" ")
  return {
    id: input.id,
    label: input.label,
    displayCommand,
    localCommand: buildLocalStackCommand(input.command, displayCommand),
    sandboxCommand: input.sandboxCommand || displayCommand,
    timeoutMs: input.timeoutMs,
    missingToolSummary: input.missingToolSummary,
  }
}

function buildLocalStackCommand(command: WorkspaceCommand, displayCommand: string): WorkspaceCommand | null {
  if (process.platform !== "win32") return ["/bin/sh", "-lc", displayCommand]
  // Use an installed executable or batch shim, with args handled by the workspace runner.
  const [program, ...args] = command
  const installed = resolveCodevalancheAbsoluteExecutableOnPath(program)
  return installed ? [installed, ...args] : null
}

function resolvePythonBinary() {
  return process.platform === "win32" ? "python" : "python3"
}

function buildShellcheckScript() {
  return [
    "const fs=require('fs');",
    "const path=require('path');",
    "const {spawnSync}=require('child_process');",
    "const ignored=new Set(['.creator','.git','.next','node_modules']);",
    "const rootIgnored=new Set(['dist','build','coverage','out','target']);",
    "const files=[];",
    "function visit(dir,depth){for(const entry of fs.readdirSync(dir,{withFileTypes:true})){if(ignored.has(entry.name)||(depth===0&&rootIgnored.has(entry.name)))continue;const p=path.join(dir,entry.name);if(entry.isDirectory())visit(p,depth+1);else if(entry.isFile()&&/\\.(?:sh|bash)$/i.test(entry.name))files.push(p);}}",
    "visit('.',0);",
    "if(files.length===0)process.exit(0);",
    "const result=spawnSync('shellcheck',['-S','error',...files],{encoding:'utf8'});",
    "if(result.error&&result.error.code==='ENOENT'){console.error('shellcheck command not found');process.exit(127);}",
    "process.stdout.write(result.stdout||'');",
    "process.stderr.write(result.stderr||'');",
    "process.exit(result.status??1);",
  ].join("")
}

async function collectWorkspaceFilePaths(workspaceRoot: string): Promise<string[]> {
  const files: string[] = []

  async function visit(directory: string, relativeDirectory = "") {
    if (files.length >= MAX_STACK_SCAN_FILES) {
      return
    }

    let entries: Array<import("node:fs").Dirent>
    try {
      entries = await fs.readdir(/*turbopackIgnore: true*/ directory, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (files.length >= MAX_STACK_SCAN_FILES) {
        return
      }

      if (entry.isSymbolicLink()) {
        continue
      }

      const relativePath = [relativeDirectory, entry.name]
        .filter(Boolean)
        .join("/")
      let absolutePath: string
      try {
        absolutePath = resolveWorkspaceFilePath(workspaceRoot, relativePath)
      } catch {
        continue
      }

      if (entry.isDirectory()) {
        if (!isCodevalancheWorkspaceGeneratedDirectoryName(entry.name, relativeDirectory)) {
          await visit(absolutePath, relativePath)
        }
        continue
      }

      if (!entry.isFile()) {
        continue
      }

      files.push(relativePath)
    }
  }

  await visit(workspaceRoot)
  return files
}

async function hasPytestEvidence(workspaceRoot: string, fileSet: Set<string>) {
  if (fileSet.has("pytest.ini")) {
    return true
  }

  const requirements = fileSet.has("requirements.txt")
    ? await readSmallTextFile(workspaceRoot, "requirements.txt")
    : ""
  const pyproject = fileSet.has("pyproject.toml")
    ? await readSmallTextFile(workspaceRoot, "pyproject.toml")
    : ""
  const setupCfg = fileSet.has("setup.cfg")
    ? await readSmallTextFile(workspaceRoot, "setup.cfg")
    : ""

  return /\bpytest\b/i.test(`${requirements}\n${pyproject}\n${setupCfg}`)
}

async function readPackageJson(workspaceRoot: string, relativePath: string): Promise<{
  scripts?: Record<string, unknown>
} | null> {
  const raw = await readSmallTextFile(workspaceRoot, relativePath)
  if (!raw) return null
  try {
    return JSON.parse(raw) as { scripts?: Record<string, unknown> }
  } catch {
    return null
  }
}

function hasCppEvidence(fileSet: Set<string>, files: string[]) {
  return (
    fileSet.has("CMakeLists.txt") ||
    fileSet.has("Makefile") ||
    files.some((file) => /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(file))
  )
}

function hasShellEvidence(files: string[]) {
  return files.some((file) => /\.(?:sh|bash)$/i.test(file))
}

async function readSmallTextFile(workspaceRoot: string, relativePath: string) {
  try {
    const filePath = resolveWorkspaceFilePath(workspaceRoot, relativePath)
    const stats = await fs.lstat(/*turbopackIgnore: true*/ filePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink > 1 || stats.size > 256 * 1024) {
      return ""
    }
    return await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch {
    return ""
  }
}
