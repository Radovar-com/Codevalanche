import { createHash } from "node:crypto"
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

const TAURI_CLI_PACKAGE = "@tauri-apps/cli"
const TAURI_ENTRY = "tauri.js"

export function measureCodevalancheTauriCliIdentity({
  repoRoot,
  platformPackageName,
  expectedIdentity,
} = {}) {
  const root = requireRealDirectory(repoRoot, "tauri_cli_repo_root_invalid")
  const selectedPlatformPackage = platformPackageName ?? resolveTauriPlatformPackageName()
  if (!/^@tauri-apps\/cli-[a-z0-9-]+$/u.test(selectedPlatformPackage)) {
    throw new Error("tauri_cli_platform_package_invalid")
  }
  const rootPackage = readJson(path.join(root, "package.json"), "tauri_cli_root_package_invalid")
  const lockfile = readJson(path.join(root, "package-lock.json"), "tauri_cli_lockfile_invalid")
  if (lockfile.lockfileVersion !== 3 || !isRecord(lockfile.packages)) {
    throw new Error("tauri_cli_lockfile_invalid")
  }
  const wrapperRoot = packageDirectory(root, TAURI_CLI_PACKAGE)
  const platformRoot = packageDirectory(root, selectedPlatformPackage)
  const wrapperPackagePath = path.join(wrapperRoot, "package.json")
  const platformPackagePath = path.join(platformRoot, "package.json")
  const wrapperPackageBytes = readRegularFile(wrapperPackagePath, "tauri_cli_package_json_invalid")
  const platformPackageBytes = readRegularFile(platformPackagePath, "tauri_cli_platform_package_json_invalid")
  const wrapperPackage = parseJsonBytes(wrapperPackageBytes, "tauri_cli_package_json_invalid")
  const platformPackage = parseJsonBytes(platformPackageBytes, "tauri_cli_platform_package_json_invalid")
  const declared = rootPackage.devDependencies?.[TAURI_CLI_PACKAGE]
    ?? rootPackage.dependencies?.[TAURI_CLI_PACKAGE]
  const rootLockDeclared = lockfile.packages[""]?.devDependencies?.[TAURI_CLI_PACKAGE]
    ?? lockfile.packages[""]?.dependencies?.[TAURI_CLI_PACKAGE]
  const wrapperLock = lockfile.packages["node_modules/@tauri-apps/cli"]
  const platformLock = lockfile.packages[`node_modules/${selectedPlatformPackage}`]
  const version = wrapperPackage.version
  if (wrapperPackage.name !== TAURI_CLI_PACKAGE
    || platformPackage.name !== selectedPlatformPackage
    || typeof version !== "string"
    || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)
    || declared !== version
    || rootLockDeclared !== version
    || wrapperLock?.version !== version
    || platformLock?.version !== version
    || platformPackage.version !== version
    || wrapperPackage.optionalDependencies?.[selectedPlatformPackage] !== version) {
    throw new Error("tauri_cli_version_mismatch")
  }
  const wrapperLockIdentity = normalizeLockIdentity(wrapperLock, "tauri_cli_wrapper_lock_identity_invalid")
  const platformLockIdentity = normalizeLockIdentity(platformLock, "tauri_cli_platform_lock_identity_invalid")
  const entryPath = path.join(wrapperRoot, TAURI_ENTRY)
  const entryBytes = readRegularFile(entryPath, "tauri_cli_entry_invalid")
  const wrapperTree = measurePackageTree(wrapperRoot, "tauri_cli_wrapper_tree_invalid")
  const platformTree = measurePackageTree(platformRoot, "tauri_cli_platform_tree_invalid")
  const identity = {
    schema: "codevalanche.desktop.tauri-cli-identity@1",
    name: TAURI_CLI_PACKAGE,
    version,
    entry: TAURI_ENTRY,
    entrySha256: digest(entryBytes),
    packageJsonSha256: digest(wrapperPackageBytes),
    packageTree: wrapperTree,
    platformPackage: {
      name: selectedPlatformPackage,
      version,
      packageJsonSha256: digest(platformPackageBytes),
      packageTree: platformTree,
    },
    lock: {
      wrapper: wrapperLockIdentity,
      platform: platformLockIdentity,
    },
  }
  if (expectedIdentity !== undefined && !isDeepStrictEqual(identity, expectedIdentity)) {
    throw new Error("tauri_cli_identity_mismatch")
  }
  return { entryPath: realpathSync(entryPath), identity }
}

function resolveTauriPlatformPackageName() {
  const key = `${process.platform}-${process.arch}`
  const packages = {
    "win32-x64": "@tauri-apps/cli-win32-x64-msvc",
    "win32-ia32": "@tauri-apps/cli-win32-ia32-msvc",
    "win32-arm64": "@tauri-apps/cli-win32-arm64-msvc",
    "darwin-x64": "@tauri-apps/cli-darwin-x64",
    "darwin-arm64": "@tauri-apps/cli-darwin-arm64",
    "linux-x64": "@tauri-apps/cli-linux-x64-gnu",
    "linux-arm64": "@tauri-apps/cli-linux-arm64-gnu",
    "linux-arm": "@tauri-apps/cli-linux-arm-gnueabihf",
    "linux-riscv64": "@tauri-apps/cli-linux-riscv64-gnu",
  }
  const selected = packages[key]
  if (!selected) throw new Error(`tauri_cli_platform_unsupported:${key}`)
  return selected
}

function normalizeLockIdentity(value, code) {
  if (!isRecord(value)
    || typeof value.version !== "string"
    || typeof value.resolved !== "string"
    || value.resolved.length === 0
    || typeof value.integrity !== "string"
    || value.integrity.length === 0) {
    throw new Error(code)
  }
  return {
    version: value.version,
    resolved: value.resolved,
    integrity: value.integrity,
  }
}

function measurePackageTree(packageRoot, code) {
  const canonicalRoot = requireRealDirectory(packageRoot, code)
  const files = []
  const foldedPaths = new Set()
  const visit = (directory, relativeDirectory) => {
    const before = lstatSync(directory, { bigint: true })
    if (isLink(before) || !before.isDirectory()) throw new Error(code)
    const canonicalDirectory = realpathSync(directory)
    assertContained(canonicalRoot, canonicalDirectory, code)
    const entries = readdirSync(directory).sort()
    for (const name of entries) {
      const absolute = path.join(directory, name)
      const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name
      const folded = relative.toLowerCase()
      if (foldedPaths.has(folded)) throw new Error(`${code}:case_collision`)
      foldedPaths.add(folded)
      const info = lstatSync(absolute, { bigint: true })
      if (isLink(info)) throw new Error(`${code}:link_forbidden`)
      if (info.isDirectory()) visit(absolute, relative)
      else if (info.isFile()) {
        const bytes = readRegularFile(absolute, code)
        files.push({ path: relative, size: bytes.length, sha256: digest(bytes) })
      } else throw new Error(`${code}:non_regular_entry`)
    }
    const after = lstatSync(directory, { bigint: true })
    if (!sameIdentity(before, after) || realpathSync(directory) !== canonicalDirectory) {
      throw new Error(`${code}:directory_changed`)
    }
  }
  visit(canonicalRoot, "")
  const totalBytes = files.reduce((total, entry) => total + entry.size, 0)
  return {
    fileCount: files.length,
    totalBytes,
    sha256: digest(Buffer.from(JSON.stringify(files), "utf8")),
  }
}

function packageDirectory(repoRoot, packageName) {
  return path.join(repoRoot, "node_modules", ...packageName.split("/"))
}

function readJson(filePath, code) {
  return parseJsonBytes(readRegularFile(filePath, code), code)
}

function parseJsonBytes(bytes, code) {
  try {
    const value = JSON.parse(bytes.toString("utf8"))
    if (!isRecord(value)) throw new Error(code)
    return value
  } catch {
    throw new Error(code)
  }
}

function readRegularFile(filePath, code) {
  const before = lstatSync(filePath, { bigint: true })
  if (isLink(before) || !before.isFile()) throw new Error(code)
  const canonical = realpathSync(filePath)
  const bytes = readFileSync(filePath)
  const after = lstatSync(filePath, { bigint: true })
  if (!sameIdentity(before, after)
    || after.size !== BigInt(bytes.length)
    || realpathSync(filePath) !== canonical) {
    throw new Error(`${code}:file_changed`)
  }
  return bytes
}

function requireRealDirectory(value, code) {
  const resolved = path.resolve(String(value || ""))
  const info = lstatSync(resolved)
  if (isLink(info) || !info.isDirectory()) throw new Error(code)
  return realpathSync(resolved)
}

function assertContained(root, candidate, code) {
  const relative = path.relative(root, candidate)
  if (relative !== "" && (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
    throw new Error(`${code}:path_escape`)
  }
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function isLink(info) {
  return info.isSymbolicLink() || (typeof info.isReparsePoint === "function" && info.isReparsePoint())
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
