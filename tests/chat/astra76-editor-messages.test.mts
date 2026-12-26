import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { codevalancheWorkspaceFileOperationRequests, codevalancheWorkspaceFilesRequests } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { studioBundleRequire } from "../_helpers/studioBundleRequire.mts"
import { joinCodevalancheFailureDetail, toCodevalancheFailureNotice } from "../../lib/agent/codevalancheUserFacingFailure.ts"

const root = process.cwd()
const controller = "app/studio/_components/containers/FileEditorContainer.tsx"
const failures = "app/studio/_components/containers/fileEditorFailures.ts"
const workspace = "app/studio/_components/CodevalancheStudioCodeWorkspace.tsx"
const helpers = "app/studio/_components/CodevalancheStudioCodeWorkspace.helpers.ts"
const raw = "EACCES: permission denied, open '/home/alice/private/token.txt'\n at writeFile (node:fs:12:3)"
const messages = CODEVALANCHE_STUDIO_MESSAGES_EN as Record<string, unknown>
function translate(key: string, values: Record<string, unknown> = {}) {
  let text = String(messages[key] ?? key)
  for (const [key, value] of Object.entries(values)) text = text.replaceAll(`{${key}}`, String(value))
  return text
}
function compile(source: string) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
}
function loadHelpers() {
  const studioErrors: Record<string, any> = {}
  vm.runInNewContext(compile(fs.readFileSync(path.join(root, "app/studio/_components/codevalancheStudioErrors.ts"), "utf8")), {
    exports: studioErrors, Error,
  })
  const exports: Record<string, any> = {}
  vm.runInNewContext(compile(fs.readFileSync(path.join(root, helpers), "utf8")), {
    exports,
    require: (specifier: string) => specifier === "./codevalancheStudioErrors.ts" ? studioErrors : { translateCodevalancheStudio: translate },
    Error, TextEncoder,
  })
  return exports
}
function functionSource(file: string, name: string) {
  const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found: ts.FunctionDeclaration | undefined
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(found, `production handler ${name} must exist`)
  return found.getText(source)
}
async function runHandler(file: string, name: string, call: string, options: { payload?: unknown; status?: number; thrown?: unknown; outcome?: unknown; action?: string } = {}) {
  const visible: string[] = []
  const owner = {}
  const context: Record<string, any> = {
    ...loadHelpers(), studioT: translate, Error, Date,
    selectedWorkspace: { id: "test" }, selectedPath: "app/page.tsx", absolutePath: "/private/app/page.tsx",
    state: { codeContent: "draft", baselineCodeContent: "base", newFilePath: "app/new.ts", newFileTitle: "", newFileTemplate: "component", fileOperationTargetPath: "app/new.ts", deleteConfirmation: "app/page.tsx", conflict: { kind: "external", theirs: "new", base: "base" } },
    input: {
      setError: (message: string | { sentence: string } | null) => {
        if (message) visible.push(typeof message === "string" ? message : message.sentence)
      },
      isRunningFileOperation: false, deleteConfirmation: "app/page.tsx",
      onRunFileOperation: async () => { throw options.thrown ?? new Error(raw) },
      onDeleteSelectedFile: async () => { throw options.thrown ?? new Error(raw) },
    },
    captureSelectedFileRequest: () => () => true,
    pendingSaveCopyRef: { current: null },
    discardConfirmation: { confirmDiscardChanges: async () => true },
    dispatch: () => {},
    preserveCodevalancheStudioFileLineEndings: (content: string) => content,
    digestCodevalancheStudioFileContentSha256: async () => "hash",
    buildConflictCopyPath: () => "copy.ts",
    // SOL-24n 0010: project Files URLs carry the open agent conversation (none here).
    scopeCodevalancheAgentCopyUrl: (url: string) => url,
    // Text read from the project folder is written there: the address carries no copy.
    fileWriteUrl: (url: string) => url,
    codevalancheWorkspaceFilesRequests, codevalancheWorkspaceFileOperationRequests,
    fetch: async () => {
      if (options.thrown) throw options.thrown
      return { ok: false, status: options.status ?? 500, json: async () => options.payload ?? { error: raw } }
    },
    // 27 Nov 2026: the editor asks its routes through requestCodevalancheRoute, which answers what fetch answers.
    requestCodevalancheRoute: (...args: unknown[]) => context.fetch(...args),
    fileAction: options.action ?? "rename",
    fileActionOwnerRef: { current: owner },
    fileActionOwner: owner,
    setFileActionError: (message: unknown) => { if (message) visible.push(context.formatFileActionNotice(message)) },
    setFileAction: () => {},
    setExternalNotice: (notice: { message: unknown }) => { if (notice.message) visible.push(context.formatFileActionNotice(notice.message)) },
    revealCodevalancheStudioFileFolder: async () => options.outcome ?? { status: "failed", error: raw },
    openCodevalancheStudioPathInEditor: async () => options.outcome ?? { status: "failed", error: raw },
    offeredEditors: { primary: "vscode" },
    CODEVALANCHE_STUDIO_EXTERNAL_EDITORS: [{ id: "vscode", name: "VS Code" }],
    joinCodevalancheFailureDetail, toCodevalancheFailureNotice,
  }
  const declarations = file === controller
    ? [[failures, "fileEditorFailureDetail"], [failures, "fileActionError"], [failures, "presentFileActionFailure"], [file, name]]
    : [[file, name]]
  vm.runInNewContext(compile(`${declarations.map(([from, item]) => functionSource(from, item).replace(/^export /, "")).join("\n")}; exports.run = async () => { try { ${call} } catch (error) { if (!(error instanceof CodevalancheStudioFileActionError)) throw error } };`), { ...context, exports: context })
  await context.run()
  return visible
}
function assertSafe(visible: string[], code: string) {
  assert.ok(visible.length, "the existing failure surface must still receive a message")
  for (const message of visible) {
    assert.doesNotMatch(message, /\/home\/alice|\/private\/|token\.txt|node:fs| at writeFile|EACCES|workspace_editor_open_failed|workspace_reveal_failed/)
    assert.match(message, new RegExp(code))
    assert.doesNotMatch(message, /studio\.files\./, "every key must resolve to real translated copy")
  }
}
for (const [name, handler, call, code] of [
  ["save", "saveBufferToSelectedFile", 'await saveBufferToSelectedFile({rawContent:"draft",eolBaseline:"base",casSource:{kind:"content",content:"base"}})', "CV-FILE-001"],
  ["conflict copy", "handleResolveConflict", 'await handleResolveConflict("save_copy")', "CV-FILE-002"],
  ["create", "handleCreateFile", "await handleCreateFile({preventDefault(){}})", "CV-FILE-003"],
  ["rename", "handleRunFileOperation", 'await handleRunFileOperation("rename")', "CV-FILE-004"],
  ["duplicate", "handleRunFileOperation", 'await handleRunFileOperation("duplicate")', "CV-FILE-005"],
  ["delete", "handleDeleteSelectedFile", "await handleDeleteSelectedFile()", "CV-FILE-006"],
] as const) {
  test(`${name}: raw API and thrown errors become actionable file messages`, async () => {
    for (const options of [{}, { thrown: new Error(raw) }]) {
      const visible = await runHandler(controller, handler, call, options)
      assertSafe(visible, code)
      assert.match(visible[0]!, /permission|access/i)
    }
  })
}
test("file action dialog sanitizes an arbitrary rejected callback", async () => {
  assertSafe(await runHandler(workspace, "performFileAction", "await performFileAction()"), "CV-FILE-004")
})
for (const [handler, code] of [["handleRevealFolder", "CV-FILE-007"], ["handleOpenInEditor", "CV-FILE-008"]] as const) {
  test(`${handler}: native and unavailable outcomes have safe next steps`, async () => {
    for (const outcome of [{ status: "failed", error: raw }, { status: "unavailable" }]) {
      assertSafe(await runHandler(workspace, handler, `await ${handler}()`, { outcome }), code)
    }
  })
}
test("known file causes retain distinct advice, unknown text never crosses the boundary", () => {
  const helper = loadHelpers().presentCodevalancheStudioFileActionError
  assert.equal(typeof helper, "function")
  const cases = [
    [{ code: "protected_workspace_path", error: raw }, 403, /regular project file.*protected/i],
    [{ error: "ENOENT /private/file" }, 404, /Files panel.*no longer available/i],
    [{ error: "Workspace file already exists: /private/file" }, 409, /different name.*already uses/i],
    [{ error: "ENOSPC /private/file" }, 500, /storage.*space/i],
    [{ code: "workspace_file_not_utf8", error: raw }, 422, /another editor.*text/i],
    [{ code: "workspace_file_conflict", error: raw }, 409, /review.*changed/i],
    [{ error: "Unsafe workspace path: /private/file" }, 400, /path.*inside this project/i],
    [{ error: "unrecognized diagnostic /private/file" }, 500, /unsaved work.*Files panel/i],
    [new TypeError("Failed to fetch"), undefined, /unsaved work.*connection/i],
  ] as const
  for (const [failure, status, advice] of cases) {
    const message = helper("save", failure, status)
    assertSafe([message], "CV-FILE-001")
    assert.match(message, advice)
  }
})
test("all 17 locales have real, complete error copy with stable code support", async () => {
  const helper = loadHelpers().presentCodevalancheStudioFileActionError
  assert.equal(typeof helper, "function")
  const keys = ["protected", "session", "permission", "missing", "exists", "storageFull", "notText", "changed", "invalidPath", "connection", "unknown", "reveal", "vscode"]
  for (const locale of ["en", "ar", "de", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]) {
    const source = fs.readFileSync(path.join(root, `lib/localization/bundles/${locale}Studio.ts`), "utf8")
    const exports: Record<string, Record<string, unknown>> = {}
    vm.runInNewContext(compile(source), { exports, require: studioBundleRequire })
    const copy = Object.values(exports)[0]!
    for (const suffix of keys) {
      const key = `studio.files.error.${suffix}`
      assert.equal(typeof copy[key], "string", `${locale}: ${key}`)
      assert.ok(String(copy[key]).length > 10, `${locale}: ${key} must contain advice`)
      if (locale !== "en") assert.notEqual(copy[key], messages[key], `${locale} must translate ${key}`)
    }
  }
})

test("a permission failure cannot become storage-full because its path contains ENOSPC", () => {
  const present = loadHelpers().presentCodevalancheStudioFileActionError
  const message = present("save", { error: "EACCES: permission denied, open '/private/ENOSPC/file.ts'" }, 500)
  assert.match(message, /\[CV-FILE-001-PERMISSION\]$/)
  assert.doesNotMatch(message, /storage|ENOSPC/i)
})
test("unknown diagnostics cannot become invalid-path because a path contains unsafe", () => {
  const present = loadHelpers().presentCodevalancheStudioFileActionError
  const message = present("save", { error: "Unexpected transaction failure for '/private/unsafe/file.ts'" }, 500)
  assert.match(message, /\[CV-FILE-001-UNKNOWN\]$/)
  assert.doesNotMatch(message, /not allowed|unsafe/i)
})
test("HTTP 400 alone cannot claim that a file path was invalid", () => {
  const present = loadHelpers().presentCodevalancheStudioFileActionError
  const message = present("save", { error: "Invalid file write request" }, 400)
  assert.match(message, /\[CV-FILE-001-UNKNOWN\]$/)
  assert.doesNotMatch(message, /path is not allowed/i)
})
test("arbitrary path tokens and near-matching fetch text cannot choose file causes", () => {
  const present = loadHelpers().presentCodevalancheStudioFileActionError
  for (const token of ["ENOSPC", "EACCES", "EPERM", "ENOENT", "EEXIST", "not found", "does not exist", "already exists", "unsafe", "internal workspace state", "Failed to fetch", "NetworkError", "Load failed"]) {
    const message = present("save", { error: `Unexpected transaction failure for '/private/${token}/file.ts'` }, 500)
    assert.match(message, /\[CV-FILE-001-UNKNOWN\]$/, token)
  }
  const message = present("save", new TypeError("Failed to fetch /private/file"))
  assert.match(message, /\[CV-FILE-001-UNKNOWN\]$/)
})
test("structured codes and actual server refusal reasons retain their known causes", () => {
  const present = loadHelpers().presentCodevalancheStudioFileActionError
  for (const [failure, expected] of [
    [{ code: "EACCES", error: "ENOSPC: incorrect legacy text" }, "PERMISSION"],
    [{ code: "ENOSPC", error: "EACCES: incorrect legacy text" }, "STORAGEFULL"],
    [{ error: "Workspace file already exists: /private/unsafe/file.ts" }, "EXISTS"],
    [{ error: "Workspace file does not exist: /private/ENOSPC/file.ts" }, "MISSING"],
    [{ error: "Unsafe workspace path: /private/EACCES/file.ts" }, "INVALIDPATH"],
    [{ error: "Workspace path escapes root: /private/ENOSPC/file.ts" }, "INVALIDPATH"],
    [{ error: "Workspace symlink escapes root: /private/ENOENT/file.ts" }, "INVALIDPATH"],
    [{ error: "Workspace path is outside the agent writable surface: /private/file.ts" }, "INVALIDPATH"],
    [{ error: "Workspace path must not be empty" }, "INVALIDPATH"],
    [{ error: "Duplicate target path must be different from source path." }, "INVALIDPATH"],
    [{ error: "Rename target path must be different from source path." }, "INVALIDPATH"],
    [{ error: "Secret/credential and internal workspace state files (.env*, secrets/, credential dotfiles, private keys, cloud/SSH config, .git/, .creator/, .codex-run/) are protected from agent access." }, "PROTECTED"],
  ] as const) {
    assert.match(present("save", failure, 500), new RegExp(`\\[CV-FILE-001-${expected}\\]$`))
  }
})


test("HTTP 401 identifies a sign-in session instead of file permissions", () => {
  const present = loadHelpers().presentCodevalancheStudioFileActionError
  for (const failure of [{ error: "Authentication required" }, { code: "EACCES", error: raw }]) {
    const message = present("save", failure, 401)
    assertSafe([message], "CV-FILE-001-SESSION")
    assert.match(message, /sign in again/i)
    assert.doesNotMatch(message, /project owner|file permissions/i)
  }
  assert.match(present("save", { error: "Forbidden" }, 403), /CV-FILE-001-PERMISSION/)
})

test("file recovery starts with the step that helps the user", () => {
  const helper = loadHelpers()
  assert.match(helper.presentCodevalancheStudioFileActionError("save", { code: "ENOSPC" }), /^Free some space/)
  assert.match(helper.presentCodevalancheStudioFileActionError("save", { code: "EACCES" }), /^Ask the project owner/)
})
