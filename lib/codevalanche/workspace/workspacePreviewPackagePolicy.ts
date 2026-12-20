import fs from "node:fs/promises"
import { parseCodevalancheJsonText } from "../../jsonText.ts"

import { resolveWorkspaceFilePath } from "./workspaceStoreFileTree.ts"

type CodevalancheWorkspacePreviewDevServerKind = "angular" | "next" | "vite" | "none"
export type CodevalancheWorkspacePreviewPackagePolicy = {
  devServerKind: CodevalancheWorkspacePreviewDevServerKind
  devScript: string
}

const PREVIEW_ALLOWED_NEXT_DEPENDENCIES = new Set(["next", "react", "react-dom"])
const PREVIEW_ALLOWED_NEXT_DEV_DEPENDENCIES = new Set([
  "@types/node",
  "@types/react",
  "@types/react-dom",
  "typescript",
])
const PREVIEW_FORBIDDEN_SCRIPT_NAMES = new Set([
  "preinstall",
  "install",
  "postinstall",
  "predev",
  "postdev",
  "prestart",
  "poststart",
  "prepack",
  "postpack",
])
const PREVIEW_FORBIDDEN_NEXT_PACKAGE_FIELDS = new Set([
  "bundleDependencies",
  "bundledDependencies",
  "npmConfig",
  "overrides",
  "pnpm",
  "publishConfig",
  "resolutions",
  "workspaces",
])
const PREVIEW_FORBIDDEN_GENERAL_PACKAGE_FIELDS = new Set([
  "bundleDependencies",
  "bundledDependencies",
  "npmConfig",
  "publishConfig",
])
const PREVIEW_FORBIDDEN_PACKAGE_MANAGER_FILES = [
  ".npmrc",
  ".pnpmfile.cjs",
  ".pnpmfile.js",
  ".yarnrc",
  ".yarnrc.yml",
  "npm-shrinkwrap.json",
]
const PREVIEW_REGISTRY_VERSION_RE = /^(?:[\^~])?(?:\d+|\d+\.\d+|\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?$/
const PREVIEW_REMOTE_OR_FILE_VERSION_RE = /^(?:github:|git(?:\+|:)|https?:|ssh:|file:)/i
const PREVIEW_GIT_SHORTHAND_VERSION_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+(?:#.*)?$/i
const PREVIEW_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

export async function assertCodevalancheWorkspacePreviewPackagePolicy(
  workspaceRoot: string,
): Promise<CodevalancheWorkspacePreviewPackagePolicy> {
  try {
    return await inspectCodevalancheWorkspacePreviewPackagePolicy(workspaceRoot)
  } catch (error) {
    if (error && typeof error === "object") {
      Object.assign(error, { code: "PREVIEW_PACKAGE_POLICY" })
    }
    throw error
  }
}

async function inspectCodevalancheWorkspacePreviewPackagePolicy(
  workspaceRoot: string,
): Promise<CodevalancheWorkspacePreviewPackagePolicy> {
  await assertForbiddenPackageManagerFilesAbsent(workspaceRoot)
  const source = await readOptionalWorkspaceFile(workspaceRoot, "package.json")
  if (source === null) {
    return {
      devServerKind: "none",
      devScript: "",
    }
  }

  return assertCodevalancheWorkspacePreviewPackageJsonContentPolicy(source)
}

export function assertCodevalancheWorkspacePreviewPackageJsonContentPolicy(
  source: string,
): CodevalancheWorkspacePreviewPackagePolicy {
  const parsed = parseWorkspacePackageJson(source)
  const scripts = readPackageRecord(parsed, "scripts")
  const previewScript = resolvePreviewDevServer(scripts)
  const devScript = previewScript.script
  const devServerKind = previewScript.kind
  assertForbiddenPackageFieldsAbsent(parsed, devServerKind)

  const forbiddenScripts = [...PREVIEW_FORBIDDEN_SCRIPT_NAMES].filter((scriptName) =>
    typeof scripts[scriptName] === "string" && scripts[scriptName].trim().length > 0
  )
  if (forbiddenScripts.length > 0) {
    throw new Error(
      `Preview package policy blocked workspace lifecycle scripts: ${forbiddenScripts.join(", ")}.`,
    )
  }

  assertPreviewDependenciesAllowed({
    dependencies: readPackageRecord(parsed, "dependencies"),
    devDependencies: readPackageRecord(parsed, "devDependencies"),
    optionalDependencies: readPackageRecord(parsed, "optionalDependencies"),
    peerDependencies: readPackageRecord(parsed, "peerDependencies"),
    devServerKind,
  })

  return {
    devServerKind,
    devScript,
  }
}

function parseWorkspacePackageJson(source: string): unknown {
  try {
    return parseCodevalancheJsonText(source)
  } catch {
    throw new Error("Preview package policy blocked workspace: package.json is not valid JSON.")
  }
}

async function readOptionalWorkspaceFile(workspaceRoot: string, relativePath: string) {
  try {
    const filePath = resolveWorkspaceFilePath(workspaceRoot, relativePath)
    const stats = await fs.lstat(/*turbopackIgnore: true*/ filePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink > 1) {
      throw new Error(`Preview package policy blocked workspace: ${relativePath} must be a real file.`)
    }
    return await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null
    }
    throw error
  }
}

function readPackageRecord(source: unknown, key: string) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("Preview package policy blocked workspace: package.json must be an object.")
  }

  const value = (source as Record<string, unknown>)[key]
  if (value === undefined) {
    return {} as Record<string, string>
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Preview package policy blocked workspace: package.json ${key} must be an object.`)
  }

  const record: Record<string, string> = {}
  for (const [name, dependencyValue] of Object.entries(value)) {
    if (typeof dependencyValue !== "string") {
      throw new Error(`Preview package policy blocked workspace: package.json ${key}.${name} must be a string.`)
    }
    record[name] = dependencyValue
  }
  return record
}

function resolvePreviewDevServer(scripts: Record<string, string>): {
  kind: CodevalancheWorkspacePreviewDevServerKind
  script: string
} {
  const normalized = typeof scripts.dev === "string" ? scripts.dev.trim().replace(/\s+/g, " ") : ""
  if (normalized === "next dev") {
    return { kind: "next", script: normalized }
  }
  if (
    normalized === "vite" ||
    normalized === "vite --host 127.0.0.1" ||
    normalized === "vite --host=127.0.0.1" ||
    normalized === "vite --host localhost" ||
    normalized === "vite --host=localhost"
  ) {
    return { kind: "vite", script: normalized }
  }
  if (normalized === "ng serve") {
    return { kind: "angular", script: normalized }
  }
  if (isPreviewLikeDevScript(normalized)) throwUnsupportedPreviewScript("dev")

  const start = typeof scripts.start === "string" ? scripts.start.trim().replace(/\s+/g, " ") : ""
  if (start === "ng serve") {
    return { kind: "angular", script: start }
  }
  if (isPreviewLikeDevScript(start)) throwUnsupportedPreviewScript("start")
  return { kind: "none", script: normalized || start }
}

function isPreviewLikeDevScript(devScript: string) {
  return /^(?:next\s+dev\b|vite\b|ng\s+serve\b)/i.test(devScript)
}

function throwUnsupportedPreviewScript(scriptName: "dev" | "start"): never {
  throw new Error(
    `Preview package policy blocked workspace: package.json scripts.${scriptName} must be exactly \`next dev\`, \`vite\`, \`vite --host 127.0.0.1\`, or \`ng serve\`.`,
  )
}

function assertPreviewDependenciesAllowed(input: {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  optionalDependencies: Record<string, string>
  peerDependencies: Record<string, string>
  devServerKind: CodevalancheWorkspacePreviewDevServerKind
}) {
  if (input.devServerKind === "next") {
    assertDependencyNamesAllowed(input.dependencies, PREVIEW_ALLOWED_NEXT_DEPENDENCIES, "dependencies")
    assertDependencyNamesAllowed(input.devDependencies, PREVIEW_ALLOWED_NEXT_DEV_DEPENDENCIES, "devDependencies")
    assertDependencyNamesAllowed(input.optionalDependencies, new Set(), "optionalDependencies")
    assertDependencyNamesAllowed(input.peerDependencies, new Set(), "peerDependencies")
    return
  }

  assertRegistryDependenciesAllowed(input.dependencies, "dependencies")
  assertRegistryDependenciesAllowed(input.devDependencies, "devDependencies")
  assertRegistryDependenciesAllowed(input.optionalDependencies, "optionalDependencies")
  assertRegistryDependenciesAllowed(input.peerDependencies, "peerDependencies")
}

function assertDependencyNamesAllowed(
  dependencies: Record<string, string>,
  allowedNames: Set<string>,
  label: string,
) {
  const disallowed = Object.keys(dependencies).filter((name) => !allowedNames.has(name))
  if (disallowed.length === 0) {
    for (const [name, version] of Object.entries(dependencies)) {
      assertDependencyVersionAllowed(name, version, label, { strictRegistrySemver: true })
    }
    return
  }

  throw new Error(`Preview package policy blocked workspace ${label}: ${disallowed.join(", ")}.`)
}

function assertRegistryDependenciesAllowed(dependencies: Record<string, string>, label: string) {
  for (const [name, version] of Object.entries(dependencies)) {
    assertDependencyNameAllowed(name, label)
    assertDependencyVersionAllowed(name, version, label, { strictRegistrySemver: false })
  }
}

function assertDependencyNameAllowed(name: string, label: string) {
  if (PREVIEW_PACKAGE_NAME_RE.test(name)) {
    return
  }
  throw new Error(
    `Preview package policy blocked workspace ${label}.${name}: only npm registry package names are allowed.`,
  )
}

function assertDependencyVersionAllowed(
  name: string,
  version: string,
  label: string,
  input: { strictRegistrySemver: boolean },
) {
  const normalized = version.trim()
  if (input.strictRegistrySemver && PREVIEW_REGISTRY_VERSION_RE.test(normalized)) {
    return
  }
  if (!input.strictRegistrySemver && isGeneralRegistryVersionSpecifierAllowed(normalized)) {
    return
  }

  throw new Error(
    input.strictRegistrySemver
      ? `Preview package policy blocked workspace ${label}.${name} version: only pinned, caret, or tilde registry semver is allowed.`
      : `Preview package policy blocked workspace ${label}.${name} version: remote git, http, ssh, and file dependency specifiers are not allowed.`,
  )
}

function isGeneralRegistryVersionSpecifierAllowed(version: string) {
  if (!version) {
    return false
  }
  if (PREVIEW_REMOTE_OR_FILE_VERSION_RE.test(version)) {
    return false
  }
  if (PREVIEW_GIT_SHORTHAND_VERSION_RE.test(version)) {
    return false
  }
  return true
}

function assertForbiddenPackageFieldsAbsent(source: unknown, devServerKind: CodevalancheWorkspacePreviewDevServerKind) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("Preview package policy blocked workspace: package.json must be an object.")
  }

  const forbiddenFields = devServerKind === "next"
    ? PREVIEW_FORBIDDEN_NEXT_PACKAGE_FIELDS
    : PREVIEW_FORBIDDEN_GENERAL_PACKAGE_FIELDS
  const present = Object.keys(source).filter((key) => forbiddenFields.has(key))
  if (present.length === 0) {
    return
  }

  throw new Error(`Preview package policy blocked workspace package manager fields: ${present.join(", ")}.`)
}

// ---------------------------------------------------------------------------
// Scripts control
//
// The preview only ever asked one question of package.json: "is there a dev
// server I recognise?". The Scripts panel asks a wider one — "what can this
// project run?" — but it must answer it with the SAME parser and the SAME
// lifecycle-script refusal, or the two surfaces drift and the weaker one
// becomes the way in. So this section extends the policy above; it reuses
// parseWorkspacePackageJson, readPackageRecord and PREVIEW_FORBIDDEN_SCRIPT_NAMES
// rather than re-deriving them.
//
// One difference is deliberate: the preview ASSERTS lifecycle scripts absent and
// throws, because it is about to run `npm install` in that project. Listing must
// not throw for the same reason — a project with a `postinstall` would otherwise
// show an empty, unexplained script list. Listing marks such scripts blocked and
// says why. Blocked is a listed state, not an omitted one.
// ---------------------------------------------------------------------------

// Anchored, and no character class carrying a raw control byte: a name is
// accepted for its shape, never by scanning for separators to reject.
const PACKAGE_SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/

type CodevalancheWorkspacePackageScriptBlockedReason =
  | "lifecycle_script"
  | "unsupported_name"
  | "empty_command"

export type CodevalancheWorkspacePackageScript = {
  readonly name: string
  readonly command: string
  readonly runnable: boolean
  readonly blockedReason: CodevalancheWorkspacePackageScriptBlockedReason | null
}

export type CodevalancheWorkspacePackageScriptListing = {
  readonly present: boolean
  readonly scripts: readonly CodevalancheWorkspacePackageScript[]
}

type CodevalancheWorkspacePackageScriptRefusal = Error & {
  readonly code:
    | "CODEVALANCHE_WORKSPACE_SCRIPT_UNKNOWN"
    | "CODEVALANCHE_WORKSPACE_SCRIPT_BLOCKED"
}

function packageScriptRefusal(
  code: CodevalancheWorkspacePackageScriptRefusal["code"],
  message: string,
): CodevalancheWorkspacePackageScriptRefusal {
  return Object.assign(new Error(message), { code })
}

export function listCodevalancheWorkspacePackageScriptsFromContent(
  source: string,
): readonly CodevalancheWorkspacePackageScript[] {
  const parsed = parseWorkspacePackageJson(source)
  const scripts = readPackageRecord(parsed, "scripts")
  return Object.entries(scripts).map(([name, command]) => {
    const trimmed = command.trim()
    const blockedReason = resolvePackageScriptBlockedReason(name, trimmed)
    return {
      name,
      command: trimmed,
      runnable: blockedReason === null,
      blockedReason,
    }
  })
}

function resolvePackageScriptBlockedReason(
  name: string,
  command: string,
): CodevalancheWorkspacePackageScriptBlockedReason | null {
  if (PREVIEW_FORBIDDEN_SCRIPT_NAMES.has(name)) return "lifecycle_script"
  if (!PACKAGE_SCRIPT_NAME_RE.test(name)) return "unsupported_name"
  if (command.length === 0) return "empty_command"
  return null
}

export async function listCodevalancheWorkspacePackageScripts(
  workspaceRoot: string,
): Promise<CodevalancheWorkspacePackageScriptListing> {
  const source = await readOptionalWorkspaceFile(workspaceRoot, "package.json")
  if (source === null) {
    return { present: false, scripts: [] }
  }
  return { present: true, scripts: listCodevalancheWorkspacePackageScriptsFromContent(source) }
}

/**
 * Turn a chosen script NAME into an argv tail. The name must be found by exact
 * identity in the parsed list — this is what makes free text unrunnable. There is
 * no path from a request body to a shell string: the caller supplies a name, the
 * FILE supplies the command, and the process door supplies the binary.
 */
export function resolveCodevalancheWorkspacePackageScriptRunPlan(input: {
  source: string
  name: string
}): { name: string; command: string; args: readonly string[] } {
  const scripts = listCodevalancheWorkspacePackageScriptsFromContent(input.source)
  const found = scripts.find((script) => script.name === input.name)
  if (!found) {
    throw packageScriptRefusal(
      "CODEVALANCHE_WORKSPACE_SCRIPT_UNKNOWN",
      `No script named ${describeRefusedScriptName(input.name)} in this project's package.json.`,
    )
  }
  if (!found.runnable) {
    throw packageScriptRefusal(
      "CODEVALANCHE_WORKSPACE_SCRIPT_BLOCKED",
      `Script ${found.name} cannot be run from Codevalanche: ${describeScriptBlockedReason(found.blockedReason)}.`,
    )
  }
  // `npm run <name>` and nothing else. `found.name` — not `input.name` — is what
  // reaches argv, so the string that runs is the one that came out of the file.
  return { name: found.name, command: found.command, args: ["run", found.name] }
}

function describeRefusedScriptName(name: string) {
  // A refused name is attacker-controlled text. Echoing it into a message that
  // reaches a log or a toast is how free text gets a second life; report its
  // shape unless it is already a plain, listable name.
  return PACKAGE_SCRIPT_NAME_RE.test(name) ? name : "that"
}

function describeScriptBlockedReason(
  reason: CodevalancheWorkspacePackageScriptBlockedReason | null,
) {
  if (reason === "lifecycle_script") return "npm lifecycle scripts run themselves and are not offered here"
  if (reason === "unsupported_name") return "its name is not a plain script name"
  if (reason === "empty_command") return "it has no command"
  return "it is not runnable"
}

async function assertForbiddenPackageManagerFilesAbsent(workspaceRoot: string) {
  const present: string[] = []
  await Promise.all(PREVIEW_FORBIDDEN_PACKAGE_MANAGER_FILES.map(async (relativePath) => {
    try {
      await fs.access(/*turbopackIgnore: true*/ resolveWorkspaceFilePath(workspaceRoot, relativePath))
      present.push(relativePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error
      }
    }
  }))

  if (present.length === 0) {
    return
  }

  throw new Error(
    `Preview package policy blocked workspace package manager files: ${present.sort().join(", ")}.`,
  )
}
