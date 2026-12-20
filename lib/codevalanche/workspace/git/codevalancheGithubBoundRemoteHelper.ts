import { addSubcommandSafetyFlags, sameStringArrays } from "./codevalancheSterileGitInvocations.ts"
import { spawn } from "node:child_process"
import { Cause, Effect } from "effect"
import fs from "node:fs/promises"
import { createExclusiveFile } from "../../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import {
  buildCodevalancheSterileGitEnv,
  type CodevalancheSterileGitExecutableIdentity,
  type CodevalancheSterileGitRuntime,
} from "./codevalancheSterileGitRuntime.ts"
import { findGitSubcommand, type CodevalancheEffectiveGitScalars } from "./codevalancheSterileGitConfig.ts"
import { pageStoreExclusion, pageStoreIndexCheck } from "./gitPagePaths.ts"
import { stopCodevalancheWorkspaceProcessTree } from "../workspaceProcessTree.ts"

 // Lot G — G2 (REL-12)

export const DEFAULT_TIMEOUT_MS = 60_000

export const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024

export type CodevalancheSterileGitResult = {
  exitCode: number
  stdout: string
  stderr: string
  /** Opt-in bytes for blob readers; ordinary callers keep the text contract. */
  stdoutBytes?: Uint8Array
}

export type CodevalancheSterileGitOptions = {
  /** latin1 preserves patch bytes one-to-one until they are sent back to Git. */
  outputEncoding?: "utf8" | "latin1"
  cwd: string
  stdin?: string | Uint8Array
  timeoutMs?: number
  maxBuffer?: number
  windowsHide?: boolean
  captureStdoutBytes?: boolean
  githubCredentialAuthority?: CodevalancheGithubCredentialAuthority
  /**
   * WP-WORKSCAN M2 (15 Oct 2026): the caller no longer wants the answer. Before
   * the spawn nothing is started; after it the process tree is stopped, exactly
   * as on a timeout. Either way the result is `CODEVALANCHE_STERILE_GIT_ABORTED`.
   * Inspection callers only: a read that was abandoned must not keep walking a
   * large tree for nobody.
   */
  signal?: AbortSignal
}

export type CodevalancheGithubCredentialAuthority = {
  readonly kind: "codevalanche_github_credential_authority"
}

export type CodevalancheGithubCredentialStoreEnvironmentName =
  | "APPDATA"
  | "LOCALAPPDATA"
  | "USERPROFILE"
  | "HOME"
  | "XDG_CONFIG_HOME"

export type CodevalancheGithubCredentialStoreEnvironment = Readonly<
  Partial<Record<CodevalancheGithubCredentialStoreEnvironmentName, string>>
>

export type CodevalancheGithubCredentialAuthorityRecord = {
  readonly purpose: "clone" | "push"
  readonly nameWithOwner: string
  readonly repositoryPath: string
  readonly repositoryUrl: string
  readonly ghExecutable: CodevalancheSterileGitExecutableIdentity
  readonly helperCommand: string
  readonly storeEnvironment: CodevalancheGithubCredentialStoreEnvironment
  readonly transportGitDirectory: CodevalancheGithubTransportGitDirectory | null
  readonly objectDirectory: CodevalancheGithubObjectDirectory | null
  repositoryConfigs: readonly CodevalancheGithubRepositoryConfigSnapshot[]
  disposed: boolean
}

export type CodevalancheGithubTransportGitDirectory = {
  readonly root: string
  busy: boolean
}

export type CodevalancheGithubObjectDirectory = {
  readonly root: string
  readonly path: string
  readonly device: string
  readonly inode: string
}

export type CodevalancheGithubRepositoryConfigSnapshot = {
  readonly path: string
  readonly root: string
} & (
  | {
    readonly exists: true
    readonly identity: CodevalancheSterileGitExecutableIdentity
    readonly content: Buffer
  }
  | { readonly exists: false }
)

export function buildCodevalancheSterileGitArgs(
  args: string[],
  runtime: CodevalancheSterileGitRuntime,
  githubCredentialHelperCommand?: string,
  effectiveAutocrlf?: "true" | "false" | "input" | null,
  effectiveScalars?: CodevalancheEffectiveGitScalars,
): string[] {
  const safeArgs = addSubcommandSafetyFlags(args)
  const privatePages = pageStoreExclusion(args)
  const inspectPageIndex = pageStoreIndexCheck(args)
  if (inspectPageIndex) safeArgs[safeArgs.length - 1] = process.platform === "win32"
    ? ":(top,icase,literal).creator/pagini" : ":(top,literal).creator/pagini"
  const transport = isGitTransportCommand(args)
  return [
    "--no-pager",
    privatePages || inspectPageIndex ? "--noglob-pathspecs" : "--literal-pathspecs",
    "-c",
    `core.hooksPath=${toGitPath(runtime.hooksRoot)}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    `core.attributesFile=${toGitPath(runtime.attributesPath)}`,
    "-c",
    `init.templateDir=${toGitPath(runtime.templateRoot)}`,
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "maintenance.autoDetach=false",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "tag.gpgSign=false",
    "-c",
    "tag.forceSignAnnotated=false",
    "-c",
    "merge.verifySignatures=false",
    "-c",
    "log.showSignature=false",
    "-c",
    `gpg.program=${toGitPath(runtime.disabledProgramPath)}`,
    "-c",
    `gpg.openpgp.program=${toGitPath(runtime.disabledProgramPath)}`,
    "-c",
    `gpg.x509.program=${toGitPath(runtime.disabledProgramPath)}`,
    "-c",
    `gpg.ssh.program=${toGitPath(runtime.disabledProgramPath)}`,
    "-c",
    "pager.branch=false",
    "-c",
    "pager.diff=false",
    "-c",
    "pager.log=false",
    "-c",
    "pager.show=false",
    ...(effectiveAutocrlf ? ["-c", `core.autocrlf=${effectiveAutocrlf}`] : []),
    ...(effectiveScalars ? [
      ...(effectiveScalars.longpaths === null ? [] : ["-c", `core.longpaths=${effectiveScalars.longpaths}`]),
      "-c", `core.excludesFile=${effectiveScalars.excludesFile}`,
      ...(findGitSubcommand(args)?.name === "commit" ? [
        ...(effectiveScalars.name === null ? [] : ["-c", `user.name=${effectiveScalars.name}`]),
        ...(effectiveScalars.email === null ? [] : ["-c", `user.email=${effectiveScalars.email}`]),
      ] : []),
    ] : []),
    ...(transport ? [
      "-c", "credential.helper=",
      "-c", `core.askPass=${toGitPath(runtime.disabledProgramPath)}`,
      "-c", "credential.interactive=false",
      "-c", "core.gitProxy=none",
      "-c", "ssh.variant=ssh",
      "-c", "fetch.recurseSubmodules=false",
      "-c", "submodule.recurse=false",
      "-c", "push.recurseSubmodules=no",
    ] : []),
    ...(githubCredentialHelperCommand
      ? [
        "-c",
        `core.askPass=${toGitPath(runtime.disabledProgramPath)}`,
        "-c",
        "credential.interactive=false",
        "-c",
        "credential.https://github.com.helper=",
        "-c",
        `credential.https://github.com.helper=${githubCredentialHelperCommand}`,
      ]
      : []),
    ...safeArgs,
    ...(privatePages ? ["--", ".", ...privatePages] : []),
  ]
}

/**
 * Runs the credential-bearing HTTPS process before a repository exists in its
 * cwd. `remote-curl` binds argv[2], loads credentials/config, and answers
 * `capabilities` without network I/O. Only after that handshake do we create
 * the minimal repository its fixed `send-pack --stateless-rpc` child needs.
 * Consequently the child may read the minimal local config for object packing,
 * but it has neither a transport nor authority to select one: authenticated
 * HTTP remains in the already-bound, repository-free parent process.
 */
export async function runCodevalancheGithubBoundRemoteHelper(
  args: string[],
  options: CodevalancheSterileGitOptions,
  runtime: CodevalancheSterileGitRuntime,
  credential: CodevalancheGithubCredentialAuthorityRecord,
): Promise<CodevalancheSterileGitResult> {
  const transport = credential.transportGitDirectory
  if (!transport || !credential.objectDirectory) {
    throw new Error("codevalanche_github_credential_transport_missing")
  }
  if (transport.busy) throw new Error("codevalanche_github_credential_transport_busy")
  let materialized = false, disposalFailure: { value: unknown } | undefined
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    // Disposal failure wins over protocol failure, and must keep this lease busy.
    yield* Effect.acquireRelease(Effect.sync(() => { transport.busy = true }), () => Effect.promise(async () => {
      if (materialized) try { await disposeCodevalancheGithubSendPackRepository(transport) }
      catch (value) { disposalFailure = { value }; throw value }
      transport.busy = false
    }))
    yield* Effect.promise(() => assertCodevalancheGithubTransportRootEmpty(transport))
    const environment = buildCodevalancheSterileGitEnv(process.env, runtime)
    Object.assign(environment, credential.storeEnvironment)
    environment.GIT_CONFIG_GLOBAL = codevalancheGitNullDevice()
    environment.GIT_ASKPASS = runtime.disabledProgramPath
    environment.SSH_ASKPASS = runtime.disabledProgramPath
    environment.GCM_INTERACTIVE = "Never"
    environment.GH_PROMPT_DISABLED = "1"
    environment.GIT_OBJECT_DIRECTORY = credential.objectDirectory!.path
    environment.GIT_CEILING_DIRECTORIES = transport.root
    delete environment.GIT_DIR
    delete environment.GIT_WORK_TREE
    delete environment.GIT_INDEX_FILE
    const invocationArgs = buildCodevalancheSterileGitArgs(
      ["remote-https", "codevalanche-github-bound", credential.repositoryUrl],
      runtime,
      credential.helperCommand,
    )
    const timeoutMs = normalizePositiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS)
    const maxBuffer = normalizePositiveInteger(options.maxBuffer, DEFAULT_MAX_BUFFER)
    const stderr: Buffer[] = []
    const lineQueue: string[] = []
    const lineWaiters: Array<(line: string | null) => void> = [], unbind: Array<() => void> = []
    let outputBytes = 0
    let timedOut = false
    let spawnErrorMessage = ""
    let lineBuffer = "", stdoutEnded = false, childClosed = false
    let stopping: Promise<void> | undefined, finishClose!: (code: number) => void
    const close = new Promise<number>(resolve => { finishClose = resolve })
    const child = yield* Effect.acquireRelease(Effect.sync(() => spawn(runtime.gitExecutable.realPath, invocationArgs, {
      cwd: transport.root,
      env: environment,
      windowsHide: options.windowsHide ?? true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    })), child => Effect.promise(async () => {
      if (!childClosed) stopping ??= stopCodevalancheWorkspaceProcessTree(child, "SIGTERM")
      if (stopping) await stopping
      if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end()
      await close // A Scope is not a native kill receipt: retain the existing real-close gate.
      for (const release of unbind) release()
      while (lineWaiters.length) lineWaiters.shift()?.(null)
      lineQueue.length = 0; lineBuffer = ""
    }))
    const stop = () => stopping ??= stopCodevalancheWorkspaceProcessTree(child, "SIGTERM")
    const deliverLine = (line: string) => {
      const waiter = lineWaiters.shift()
      if (waiter) waiter(line)
      else lineQueue.push(line)
    }
    const onStdout = (chunk: unknown) => {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      outputBytes += value.byteLength
      if (outputBytes > maxBuffer) {
        lineBuffer = ""
        void stop()
        return
      }
      lineBuffer += value.toString("utf8")
      for (;;) {
        const newline = lineBuffer.indexOf("\n")
        if (newline < 0) break
        deliverLine(lineBuffer.slice(0, newline).replace(/\r$/, ""))
        lineBuffer = lineBuffer.slice(newline + 1)
      }
    }
    const onEnd = () => {
      if (lineBuffer) deliverLine(lineBuffer.replace(/\r$/, ""))
      stdoutEnded = true
      while (lineWaiters.length > 0) lineWaiters.shift()?.(null)
    }
    const onStderr = (chunk: unknown) => {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      outputBytes += value.byteLength
      if (outputBytes > maxBuffer) { void stop(); return }
      stderr.push(value)
    }
    const onError = (error: Error) => { spawnErrorMessage = error.message }
    const onClose = (code: number | null) => { childClosed = true; finishClose(typeof code === "number" ? code : 1) }
    const listeners = [
      [child, "close", onClose], [child, "error", onError],
      [child.stdin, "error", () => undefined],
      [child.stdout, "data", onStdout], [child.stdout, "end", onEnd],
      [child.stderr, "data", onStderr],
    ] as const
    for (const [source, event, listener] of listeners) {
      const emitter: import("node:events").EventEmitter = source
      emitter.on(event, listener); unbind.push(() => emitter.removeListener(event, listener))
    }
    yield* Effect.forkScoped(Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.promise(async () => { timedOut = true; await stop() }))), { startImmediately: true })
    const nextLine = () => {
      const queued = lineQueue.shift()
      if (queued !== undefined) return Promise.resolve(queued)
      if (stdoutEnded) return Promise.resolve(null)
      return new Promise<string | null>(resolve => lineWaiters.push(resolve))
    }
    const readBlock = async () => {
      const lines: string[] = []
      for (;;) {
        const line = await nextLine()
        if (line === null) {
          if (outputBytes > maxBuffer) return lines
          throw new Error(`codevalanche_github_remote_helper_protocol_truncated:${Buffer.concat(stderr).toString("utf8")}`)
        }
        if (line === "") return lines
        lines.push(line)
      }
    }
    const writeLine = (line: string) => child.stdin.write(`${line}\n`)
    return yield* Effect.uninterruptible(Effect.tryPromise({ try: async () => {
      writeLine("capabilities")
      const capabilities = await readBlock()
      if (outputBytes > maxBuffer) {
        await close
        return { exitCode: 125, stdout: "", stderr: `git_output_exceeded_${maxBuffer}_bytes` }
      }
      if (!capabilities.includes("option") || (args[0] === "push" && !capabilities.includes("push"))) {
        throw new Error("codevalanche_github_remote_helper_capability_missing")
      }
      let lease = ""
      if (args[0] === "push") {
        await materializeCodevalancheGithubSendPackRepository(transport)
        materialized = true
        lease = args[2]?.slice("--force-with-lease=".length) ?? ""
        writeLine(`option cas ${lease}`)
        if (await nextLine() !== "ok") throw new Error("codevalanche_github_remote_helper_cas_refused")
        writeLine(`push ${args[4]}`)
        writeLine("")
      } else writeLine("list")
      const response = await readBlock()
      child.stdin.end()
      const exitCode = await close
      if (timedOut) return { exitCode: 124, stdout: "", stderr: `git_timeout_after_${timeoutMs}ms` }
      if (outputBytes > maxBuffer) return { exitCode: 125, stdout: "", stderr: `git_output_exceeded_${maxBuffer}_bytes` }
      if (spawnErrorMessage) return { exitCode: 1, stdout: "", stderr: spawnErrorMessage }
      if (args[0] === "push") {
        const ref = `refs/heads/${lease.slice("refs/heads/".length).split(":", 1)[0]}`
        const ok = response.some(line => line === `ok ${ref}`) && !response.some(line => line.startsWith("error "))
        return {
          exitCode: exitCode === 0 && ok ? 0 : exitCode || 1,
          stdout: response.length > 0 ? `${response.join("\n")}\n` : "",
          stderr: Buffer.concat(stderr).toString("utf8"),
        }
      }
      if (exitCode !== 0) return { exitCode, stdout: "", stderr: Buffer.concat(stderr).toString("utf8") }
      const requestedRef = args[4] ?? ""
      const matches = response.map(line => line.match(/^([a-f0-9]{40}) (refs\/heads\/[A-Za-z0-9._/-]+)$/))
        .filter((match): match is RegExpMatchArray => Boolean(match && match[2] === requestedRef))
      if (matches.length === 0) return { exitCode: 2, stdout: "", stderr: "" }
      if (matches.length !== 1) throw new Error("codevalanche_github_remote_branch_payload_invalid")
      return { exitCode: 0, stdout: `${matches[0]?.[1]}\t${requestedRef}\n`, stderr: "" }
    }, catch: error => error }))
  })).pipe(Effect.catchCause(cause => Effect.fail(disposalFailure ? disposalFailure.value : Cause.squash(cause)))))
}

async function assertCodevalancheGithubTransportRootEmpty(
  transport: CodevalancheGithubTransportGitDirectory,
) {
  const direct = await fs.lstat(/*turbopackIgnore: true*/ transport.root)
  if (!direct.isDirectory() || direct.isSymbolicLink() || (await fs.readdir(/*turbopackIgnore: true*/ transport.root)).length > 0) {
    throw new Error("codevalanche_github_credential_transport_git_dir_changed")
  }
}

async function materializeCodevalancheGithubSendPackRepository(
  transport: CodevalancheGithubTransportGitDirectory,
) {
  await assertCodevalancheGithubTransportRootEmpty(transport)
  const gitDirectory = path.join(/*turbopackIgnore: true*/ transport.root, ".git")
  await fs.mkdir(/*turbopackIgnore: true*/ gitDirectory, { mode: 0o700 })
  await Promise.all([
    fs.mkdir(path.join(/*turbopackIgnore: true*/ gitDirectory, "objects"), { mode: 0o700 }),
    fs.mkdir(path.join(/*turbopackIgnore: true*/ gitDirectory, "refs"), { mode: 0o700 }),
    createExclusiveFile(
      path.join(gitDirectory, "config"),
      "[core]\n\trepositoryformatversion = 0\n\tbare = false\n",
      { mode: 0o600 },
    ),
    createExclusiveFile(
      path.join(gitDirectory, "HEAD"),
      "ref: refs/heads/codevalanche-credential-authority\n",
      { mode: 0o600 },
    ),
  ])
}

async function disposeCodevalancheGithubSendPackRepository(
  transport: CodevalancheGithubTransportGitDirectory,
) {
  const gitDirectory = path.join(/*turbopackIgnore: true*/ transport.root, ".git")
  const entries = (await fs.readdir(/*turbopackIgnore: true*/ gitDirectory)).sort()
  if (!sameStringArrays(entries, ["HEAD", "config", "objects", "refs"])) {
    throw new Error("codevalanche_github_credential_transport_git_dir_changed")
  }
  await Promise.all([
    fs.unlink(/*turbopackIgnore: true*/ path.join(gitDirectory, "config")),
    fs.unlink(/*turbopackIgnore: true*/ path.join(gitDirectory, "HEAD")),
  ])
  await Promise.all([
    fs.rmdir(path.join(gitDirectory, "objects")),
    fs.rmdir(path.join(gitDirectory, "refs")),
  ])
  await fs.rmdir(gitDirectory)
}

export function codevalancheGitNullDevice() {
  return process.platform === "win32" ? "NUL" : "/dev/null"
}

export function isGitTransportCommand(args: string[]): boolean {
  const command = findGitSubcommand(args)
  return Boolean(command && ["fetch", "pull", "push", "clone", "ls-remote", "remote-https"].includes(command.name))
}

export function normalizePositiveInteger(value: number | undefined, fallback: number) {
  return Number.isFinite(value) && Number(value) > 0
    ? Math.floor(Number(value))
    : fallback
}

export function toGitPath(value: string) {
  return value.replace(/\\/g, "/")
}
