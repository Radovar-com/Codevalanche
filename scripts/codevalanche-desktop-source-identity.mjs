// Extends the existing build-info/receipt; not a new provenance authority.
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertCodevalancheDesktopGitSourceRoot } from "./codevalanche-desktop-git-binding.mjs"

// @2: the application ships no Node, so the identity no longer carries a
// packaged Node runtime. `.node-version` stays an input: it pins the Node that
// runs these build scripts, not one that ships.
const SCHEMA = "codevalanche.desktop.source-identity@2"
const SHA = /^[a-f0-9]{64}$/u
const OID = /^[a-f0-9]{40}$/u
const INPUTS = [".node-version", "desktop/native/rust/Cargo.lock", "desktop/src-tauri/Cargo.lock", "desktop/src-tauri/Cargo.toml", "package-lock.json", "package.json"]
const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const canonical = value => JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
const fail = code => { throw new Error(code) }
const keys = (value, names) => value && !Array.isArray(value) && typeof value === "object" && Object.keys(value).sort().join("|") === [...names].sort().join("|")

function readSourceFile(root, relative) {
  const parts = relative.split("/")
  let cursor = root
  try {
    for (const part of parts) {
      cursor = path.join(cursor, part)
      if (lstatSync(cursor).isSymbolicLink()) fail("source_input_link_refused")
    }
    const before = lstatSync(cursor, { bigint: true })
    if (!before.isFile()) fail("source_input_not_regular")
    const bytes = readFileSync(cursor)
    const after = lstatSync(cursor, { bigint: true })
    if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(k => before[k] !== after[k]) || BigInt(bytes.length) !== after.size) fail("source_input_changed")
    return bytes
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  }
}

export function collectCodevalancheDesktopSourceIdentity(root, { declaredCommit = null } = {}) {
  root = realpathSync(root)
  declaredCommit = declaredCommit || null
  if (declaredCommit !== null && !OID.test(declaredCommit)) fail("source_declared_commit_invalid")
  const run = args => spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 128 * 1024 * 1024 })
  let authority = null
  try { authority = assertCodevalancheDesktopGitSourceRoot(root, process.env) } catch (error) {
    if (!/^source_git_root_/u.test(String(error?.message))) throw error
    try { lstatSync(path.join(root, ".git")); fail("source_git_identity_unavailable") } catch (missing) { if (missing?.code !== "ENOENT") throw missing }
  }
  let git = { commit: null, tree: null, sourcePrefix: null, dirty: null, diffSha256: null }
  if (authority) {
    const identity = run(["rev-parse", "HEAD", "HEAD^{tree}"])
    const ids = String(identity.stdout || "").trim().split(/\r?\n/u)
    const status = run(["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=dirty"])
    if (identity.status !== 0 || ids.length !== 2 || !ids.every(id => OID.test(id)) || status.status !== 0) fail("source_git_identity_unavailable")
    if (declaredCommit !== null && declaredCommit !== ids[0]) fail("source_declared_commit_mismatch")
    const dirty = status.stdout.length > 0
    const diff = dirty ? run(["diff", "--no-ext-diff", "--binary", "--ignore-submodules=dirty", "HEAD", "--"]) : null
    if (diff && diff.status !== 0) fail("source_git_diff_unavailable")
    git = { commit: ids[0], tree: ids[1], sourcePrefix: authority.sourcePrefix, dirty, diffSha256: dirty ? digest(diff.stdout) : null }
  } else {
    // An archive inside another checkout must not borrow that parent's HEAD.
    try { lstatSync(path.join(root, ".git")); fail("source_git_identity_unavailable") } catch (error) { if (error?.code !== "ENOENT") throw error }
  }
  const inputs = INPUTS.map(file => {
    const bytes = readSourceFile(root, file)
    return { path: file, sizeBytes: bytes?.length ?? null, sha256: bytes === null ? null : digest(bytes) }
  })
  const value = { schema: SCHEMA, kind: git.commit ? "git" : "archive", declaredCommit, git, inputs, releaseBindable: git.dirty === false }
  const result = { ...value, identitySha256: digest(canonical(value)) }
  return assertCodevalancheDesktopSourceIdentity(result)
}

export function assertCodevalancheDesktopSourceIdentity(value, { expectedCommit, requireRelease = false } = {}) {
  if (!keys(value, ["schema", "kind", "declaredCommit", "git", "inputs", "releaseBindable", "identitySha256"]) || value.schema !== SCHEMA) fail("source_identity_invalid")
  if (value.declaredCommit !== null && !OID.test(value.declaredCommit)) fail("source_identity_invalid")
  if (!keys(value.git, ["commit", "tree", "sourcePrefix", "dirty", "diffSha256"])) fail("source_identity_invalid")
  if (value.kind === "git") {
    if (!OID.test(value.git.commit) || !OID.test(value.git.tree) || typeof value.git.sourcePrefix !== "string" || value.git.sourcePrefix.startsWith("/") || value.git.sourcePrefix.split("/").some(part => part === "." || part === "..") || /[\\:\u0000-\u001f]/u.test(value.git.sourcePrefix) || typeof value.git.dirty !== "boolean" || (value.git.dirty ? !SHA.test(value.git.diffSha256) : value.git.diffSha256 !== null)) fail("source_identity_invalid")
    if (value.declaredCommit !== null && value.declaredCommit !== value.git.commit) fail("source_declared_commit_mismatch")
  } else if (value.kind !== "archive" || !isDeepStrictEqual(value.git, { commit: null, tree: null, sourcePrefix: null, dirty: null, diffSha256: null })) fail("source_identity_invalid")
  if (expectedCommit !== undefined && value.git.commit !== expectedCommit) fail("source_identity_commit_mismatch")
  if (!Array.isArray(value.inputs) || value.inputs.length !== INPUTS.length || value.inputs.some((entry, i) => !keys(entry, ["path", "sha256", "sizeBytes"]) || entry.path !== INPUTS[i] || (entry.sha256 === null ? entry.sizeBytes !== null : !SHA.test(entry.sha256) || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0))) fail("source_identity_inputs_invalid")
  if (value.releaseBindable !== (value.git.dirty === false)) fail("source_identity_invalid")
  const { identitySha256, ...identity } = value
  if (!SHA.test(identitySha256) || digest(canonical(identity)) !== identitySha256) fail("source_identity_digest_mismatch")
  if (requireRelease && !value.releaseBindable) fail("source_identity_not_release_bindable")
  return value
}

export function assertCodevalancheDesktopPackagedSourceIdentity(root, expected, metadata = {}) {
  assertCodevalancheDesktopSourceIdentity(expected)
  const bytes = readSourceFile(root, "resources/build-info/creator-desktop-build-info.json")
  let info
  try { info = JSON.parse(bytes?.toString("utf8") || "null") } catch { fail("source_packaged_metadata_mismatch") }
  if (!info || !isDeepStrictEqual(info.sourceIdentity, expected) || info.commit !== (expected.git.commit || "unknown") || Object.entries(metadata).some(([key, value]) => info[key] !== value)) fail("source_packaged_metadata_mismatch")
  return info
}

export function assertCodevalancheDesktopSourceUnchanged(root, expected) {
  const current = collectCodevalancheDesktopSourceIdentity(root, { declaredCommit: expected.declaredCommit })
  if (!isDeepStrictEqual(current, expected)) fail("source_identity_changed_during_build")
}
