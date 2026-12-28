import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"

// Single-door census.
//
// The only door into a person's project files is apply_mutation_with_options ->
// apply_locked_authorized in the Rust projects crate
// (desktop/native/rust/codevalanche-projects/src/files.rs). The TypeScript engine that also wrote
// there is gone, so the claim is now exact: no module under lib/ or app/ writes a file at a path
// taken from a project folder, and the few that write anything at all are named below.
//
// What a write must refuse (a path that leaves the project, a link or junction swapped in before
// the write) is proven by running it: codevalanche-contained-fs/tests/escape_corpus.rs and
// atomic_writes.rs, codevalanche-projects/tests/path_escape_matrix.rs and protected_path_policy.rs.
//
// Residual, accepted: this census reads source text, not a type graph.

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const WRITE_API = /\b(?:writeFile|writeFileSync|writeFileAtomic|writeJsonFileAtomic|createWriteStream|appendFile|appendFileSync)\(/
const WORKSPACE_ROOT = /\brootDir\b|resolveWorkspaceFilePath/

/** Every module of the interface that writes a file, and what it writes. None writes project content. */
const WRITERS = [
  // The state of the web preview page (`npm run dev`), under the app's own metadata folder.
  "lib/codevalanche/studio/studioUiStateStore.ts",
  // The atomic write the module above calls.
  "lib/codevalanche/workspace/workspaceAtomicWrite.ts",
  // The list of signed-out sessions, in the app's data folder.
  "lib/codevalanche/session/sessionRevocation.ts",
  // Log files.
  "lib/observability/rotatingFile.ts",
]

test("single-door census: no module writes files derived from a workspace root", async () => {
  const writers: string[] = []
  const fromProject: string[] = []
  for (const scanRoot of ["lib", "app"]) {
    for (const entry of await readdir(path.join(REPO_ROOT, scanRoot), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue
      const absolute = path.join(entry.parentPath, entry.name)
      const content = await readFile(absolute, "utf8")
      if (!WRITE_API.test(content)) continue
      const file = path.relative(REPO_ROOT, absolute).replace(/\\/g, "/")
      writers.push(file)
      if (WORKSPACE_ROOT.test(content)) fromProject.push(file)
    }
  }
  assert.deepEqual(fromProject, [], "A module writes into a project folder. Route it through the Rust projects crate "
    + "(codevalanche-projects/src/files.rs); there is no list of exceptions.")
  assert.deepEqual(writers.sort(), [...WRITERS].sort(), "The interface gained or lost a module that writes files. "
    + "A new one belongs in Rust; a removed one leaves the list above.")
})

test("single-door: the re-check doors exist and re-derive containment themselves", async () => {
  // A door that stopped doing the work would leave every caller green. Pin the doors' own bodies.
  const fileTree = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceStoreFileTree.ts"),
    "utf8",
  )
  for (const door of [
    "prepareContainedWorkspaceWritePath",
    "prepareContainedWriteUnderRoot",
    "prepareContainedWriteUnderRootSync",
  ]) {
    assert.ok(
      new RegExp(`export (?:async )?function ${door}\\(`).test(fileTree),
      `${door} must exist — the last file writers of the interface call it`,
    )
  }
  // The under-root door's proof is a physical walk, not a re-run of a
  // caller-supplied resolver, so it cannot be satisfied with a stale value.
  assert.ok(
    /function assertContainedWriteTargetUnderRoot\([\s\S]*?assertPhysicalWorkspaceDirectory\(/.test(fileTree),
    "the under-root re-check must prove its containment root is physical",
  )
  assert.ok(
    /function assertContainedWriteTargetUnderRoot\([\s\S]*?lstatSync\(/.test(fileTree),
    "the under-root re-check must lstat every segment between the root and the target",
  )
  assert.ok(
    /function assertContainedWriteTargetUnderRoot\([\s\S]*?isSymbolicLink\(\)[\s\S]*?throw new Error\(/.test(fileTree),
    "the under-root re-check must REFUSE on a symlink or junction, never warn or skip",
  )

  const metadata = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"),
    "utf8",
  )
  assert.ok(
    /export async function prepareContainedCodevalancheMetadataWritePath\(/.test(metadata)
      && /export function prepareContainedCodevalancheMetadataWritePathSync\(/.test(metadata),
    "the .creator metadata re-check doors must exist",
  )
  // It must compose BOTH mechanisms: re-running the caller's own resolver AND
  // the independent physical walk. Either alone leaves a class of escape open.
  assert.ok(
    /prepareContainedCodevalancheMetadataWritePath\([\s\S]*?resolveCodevalancheWorkspaceInternalMetadataPath\([\s\S]*?\)/.test(metadata),
    "the metadata door must RE-RESOLVE through the metadata resolver",
  )
  assert.ok(
    /prepareContainedCodevalancheMetadataWritePath\([\s\S]*?prepareContainedWriteUnderRoot\(/.test(metadata),
    "the metadata door must ALSO run the independent physical walk",
  )
})

test("single-door: the door itself is present and asserts before locking (defense in depth)", async () => {
  const door = await readFile(
    path.join(REPO_ROOT, "desktop/native/rust/codevalanche-projects/src/files.rs"),
    "utf8",
  )
  const body = (name: string) => {
    const start = door.indexOf(`\nfn ${name}(`)
    assert.notEqual(start, -1, `${name} must exist`)
    return door.slice(start, door.indexOf("\n}\n", start))
  }
  const entry = body("apply_mutation_with_options")
  const refusal = entry.search(/if source == "agent_tool" && options\.authority\.is_none\(\) \{\s*return Err\(/)
  const lock = entry.indexOf("MutationGuard::for_files(ctx, m)")
  const write = entry.indexOf("apply_locked_authorized(")
  assert.ok(
    refusal !== -1 && refusal < lock && lock < write,
    "the entry must refuse a write without authority, then take the mutation lock, then reach the locked writer",
  )
  const locked = body("apply_locked_authorized")
  const paths = locked.search(/agent_authority::project_path\(&path\)\?[\s\S]*?tree::readable\(&path\)\?/)
  const grant = locked.search(/authority\.admit\(ctx, scope\)\?;\s*agent_authority::ensure_scope\(/)
  const lease = locked.indexOf("DirectoryLease::workspace(ctx, m)?")
  assert.ok(
    paths !== -1 && paths < grant && grant < lease,
    "the locked writer must check every path and the grant itself, before it takes the project (defense in depth)",
  )
})

test("single-door census: the metadata write resolver it trusts really is contained", async () => {
  const metadataPath = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"),
    "utf8",
  )
  for (const entry of [
    "prepareContainedCodevalancheMetadataWritePath",
    "prepareContainedCodevalancheMetadataWritePathSync",
  ]) {
    const start = metadataPath.indexOf(`export ${entry.endsWith("Sync") ? "" : "async "}function ${entry}(`)
    assert.notEqual(start, -1, `${entry} must exist`)
    const body = metadataPath.slice(start, start + 900)
    assert.match(
      body,
      /ensureCodevalancheWorkspaceInternalMetadataDirectory(?:Sync)?\(/,
      `${entry} must resolve the .creator root through the physical-directory helper`,
    )
    assert.match(
      body,
      /resolveCodevalancheWorkspaceInternalMetadataPath\(/,
      `${entry} must build its target through the internal metadata resolver`,
    )
    assert.match(
      body,
      /prepareContainedWriteUnderRoot(?:Sync)?\(\{/,
      `${entry} must hand the target to the containment re-check`,
    )
    assert.match(body, /createParentDirectory: true/u, `${entry} must create the parent it then re-checks`)
  }

  const fileTree = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceStoreFileTree.ts"),
    "utf8",
  )
  const guard = fileTree.slice(fileTree.indexOf("function assertContainedWriteTargetUnderRoot("))
  assert.notEqual(guard, "", "assertContainedWriteTargetUnderRoot must exist")
  assert.match(
    guard.slice(0, 900),
    /assertPhysicalWorkspaceDirectory\(input\.containmentRoot, input\.refusalLabel\)/,
    "the containment root must be resolved to a PHYSICAL directory, not trusted as given",
  )
  assert.match(
    guard.slice(0, 900),
    /if \(relative === "" \|\| escapesResolvedRoot\(relative\)\) \{/,
    "the escape check must be the whole condition, not a decoration beside one",
  )
})

test("the retired Activity context writer has no entry in the product census", async () => {
  const product = "lib/codevalanche/workspace/workspaceActivityContext.ts"
  await assert.rejects(readFile(path.join(REPO_ROOT, product)), { code: "ENOENT" })
  const native = await readFile(path.join(REPO_ROOT,
    "desktop/native/rust/codevalanche-conversations/src/activity_context/mod.rs"), "utf8")
  assert.match(native, /disk::with_ledger_lock\(&root, FILE,/u)
  assert.match(native, /disk::write\(&root, FILE, &bytes\)\?/u)
})
