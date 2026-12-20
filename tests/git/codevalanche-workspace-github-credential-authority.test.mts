import assert from "node:assert/strict"
import childProcess, { execFile as execFileCallback, type SpawnOptions } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { EventEmitter } from "node:events"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import { promisify } from "node:util"

import * as sterileGit from "../../lib/codevalanche/workspace/git/codevalancheSterileGit.ts"
import { ensureCodevalancheSterileGitRuntime } from "../../lib/codevalanche/workspace/git/codevalancheSterileGitRuntime.ts"

const execFile = promisify(execFileCallback)

test("B10 protected remote flow joins close before disposal and releases only its owned listeners", async t => {
  for (const mode of ["success", "cas-refused", "foreign-disposal", "capability-missing", "timeout-terminal", "timeout-truncated", "overflow-terminal", "refs", "duplicate-refs", "missing-refs", "spawn-error-terminal"] as const) await t.test(mode, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "b10-remote-scope-"))
    const repositoryPath = path.join(root, "repo"), url = "https://github.com/acme/resource-flow.git"
    await fs.mkdir(repositoryPath)
    await execFile("git", ["init", repositoryPath]); await execFile("git", ["-C", repositoryPath, "remote", "add", "origin", url])
    await fs.writeFile(path.join(root, process.platform === "win32" ? "gh.exe" : "gh"), "B10 trusted fixture gh", { mode: 0o700 })
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH", oldPath = process.env[pathKey]
    process.env[pathKey] = `${root}${path.delimiter}${oldPath ?? ""}`
    const runtime = await ensureCodevalancheSterileGitRuntime()
    const authority = await sterileGit.createCodevalancheGithubPushCredentialAuthority({ nameWithOwner: "acme/resource-flow", repositoryPath })
    const originalSpawn = childProcess.spawn
    let terminal!: () => void, stopped!: () => void, transportRoot = "", settled = false
    const reachedTerminal = new Promise<void>(resolve => { terminal = resolve })
    const stopSeen = new Promise<void>(resolve => { stopped = resolve })
    const listing = mode === "refs" || mode === "duplicate-refs" || mode === "missing-refs"
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
      kill: () => { stopped(); terminal(); return true },
    })
    const commands: string[] = []
    const responder = (chunk: Buffer) => {
      const request = chunk.toString(); commands.push(request)
      if (request === "capabilities\n") {
        assert.equal(existsSync(path.join(transportRoot, ".git")), false)
        if (mode !== "timeout-truncated") queueMicrotask(() => child.stdout.write(mode === "capability-missing" ? "option\n\n" : "option\npush\n\n"))
      }
      else if (request.startsWith("option cas ")) {
        assert.equal(existsSync(path.join(transportRoot, ".git", "config")), true)
        if (mode === "foreign-disposal") writeFileSync(path.join(transportRoot, ".git", "foreign.txt"), "preserve fixture foreign data")
        if (mode === "spawn-error-terminal") child.emit("error", new Error("fixture spawn failure"))
        queueMicrotask(() => child.stdout.write(mode === "cas-refused" || mode === "foreign-disposal" ? "refused\n" : "ok\n"))
      } else if (request === "\n") { queueMicrotask(() => { child.stdout.write("ok refs/heads/main\n\n"); terminal() }) }
      else if (request === "list\n") queueMicrotask(() => {
        child.stdout.write((mode === "missing-refs" ? "" : `${"a".repeat(40)} refs/heads/main\n`.repeat(mode === "duplicate-refs" ? 2 : 1)) + "\n")
        terminal()
      })
    }
    child.stdin.on("data", responder)
    childProcess.spawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
      if (!args.includes("remote-https")) return originalSpawn(command, [...args], options)
      transportRoot = String(options.cwd)
      assert.equal(path.dirname(transportRoot), runtime.root)
      assert.equal(existsSync(path.join(transportRoot, ".git")), false)
      return child
    }) as unknown as typeof childProcess.spawn
    syncBuiltinESMExports()
    const args = listing ? ["ls-remote", "--exit-code", "--heads", url, "refs/heads/main"] : ["push", "--porcelain", "--force-with-lease=refs/heads/main:", url, `${"a".repeat(40)}:refs/heads/main`]
    const options = { cwd: repositoryPath, githubCredentialAuthority: authority, timeoutMs: mode.startsWith("timeout-") ? 200 : 60_000, maxBuffer: mode === "overflow-terminal" ? 16 : undefined }
    const job = sterileGit.runCodevalancheSterileGit(args, options)
    void job.then(() => { settled = true }, () => { settled = true })
    const close = () => { child.stdout.end(); child.stderr.end(); child.emit("close", 0) }
    try {
      await reachedTerminal
      if (mode === "timeout-terminal") await stopSeen
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(settled, false)
      assert.equal(existsSync(path.join(transportRoot, ".git", "config")), !listing && mode !== "capability-missing" && mode !== "timeout-truncated")
      await assert.rejects(sterileGit.runCodevalancheSterileGit(args, { cwd: repositoryPath, githubCredentialAuthority: authority }), /credential_transport_busy/)
      close()
      if (mode === "cas-refused" || mode === "foreign-disposal" || mode === "capability-missing" || mode === "timeout-truncated" || mode === "duplicate-refs") {
        await assert.rejects(job, mode === "cas-refused" ? /remote_helper_cas_refused/ : mode === "foreign-disposal" ? /credential_transport_git_dir_changed/ : mode === "capability-missing" ? /remote_helper_capability_missing/ : mode === "timeout-truncated" ? /remote_helper_protocol_truncated/ : /remote_branch_payload_invalid/)
      } else {
        const result = await job
        assert.equal(result.exitCode, mode === "timeout-terminal" ? 124 : mode === "overflow-terminal" ? 125 : mode === "spawn-error-terminal" ? 1 : mode === "missing-refs" ? 2 : 0)
        if (mode === "refs") assert.equal(result.stdout, `${"a".repeat(40)}\trefs/heads/main\n`)
        if (mode === "spawn-error-terminal") assert.equal(result.stderr, "fixture spawn failure")
        if (mode === "timeout-terminal") assert.equal(result.stderr, "git_timeout_after_200ms")
        if (mode === "overflow-terminal") assert.equal(result.stderr, "git_output_exceeded_16_bytes")
      }
      if (mode === "foreign-disposal") {
        assert.equal(await fs.readFile(path.join(transportRoot, ".git", "foreign.txt"), "utf8"), "preserve fixture foreign data")
        await assert.rejects(sterileGit.runCodevalancheSterileGit(args, { cwd: repositoryPath, githubCredentialAuthority: authority }), /credential_transport_busy/)
      } else assert.equal(existsSync(path.join(transportRoot, ".git")), false)
      assert.equal(child.stdout.listenerCount("data"), 0)
      assert.equal(child.stdout.listenerCount("end"), 0)
      assert.equal(child.stderr.listenerCount("data"), 0)
      assert.equal(child.stdin.listenerCount("error"), 0)
      assert.equal(child.listenerCount("error"), 0)
      assert.equal(child.listenerCount("close"), 0)
      assert.equal(child.stdin.listeners("data").includes(responder), true, "foreign fixture listener remains owned by its creator")
      if (!listing && mode !== "capability-missing" && mode !== "timeout-truncated") assert.ok(commands.includes("option cas refs/heads/main:\n"))
    } finally {
      close(); await job.catch(() => {}); childProcess.spawn = originalSpawn; syncBuiltinESMExports()
      if (oldPath === undefined) delete process.env[pathKey]; else process.env[pathKey] = oldPath
      if (transportRoot) { assert.equal(path.dirname(transportRoot), runtime.root); assert.match(path.basename(transportRoot), /^github-transport-[a-f0-9-]+$/); await fs.rm(transportRoot, { recursive: true, force: true }) }
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

test("GitHub credential authority projects only to its exact private clone or leased push", async (t) => {
  const api = sterileGit as unknown as {
    createCodevalancheGithubCloneCredentialAuthority?: (input: {
      nameWithOwner: string
      destinationParent: string
    }) => Promise<object>
    createCodevalancheGithubPushCredentialAuthority?: (input: {
      nameWithOwner: string
      repositoryPath: string
    }) => Promise<object>
    assertCodevalancheGithubCredentialAuthorityInvocation?: (
      authority: object,
      args: readonly string[],
      cwd: string,
    ) => void
    describeCodevalancheGithubCredentialAuthority?: (authority: object) => {
      helperCommand: string
      projectedStoreKeys: readonly string[]
    }
    disposeCodevalancheGithubCredentialAuthority?: (authority: object) => Promise<void>
    runCodevalancheSterileGit: (
      args: string[],
      options: { cwd: string; githubCredentialAuthority?: object },
    ) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  }
  assert.equal(typeof api.createCodevalancheGithubCloneCredentialAuthority, "function")
  assert.equal(typeof api.createCodevalancheGithubPushCredentialAuthority, "function")
  assert.equal(typeof api.assertCodevalancheGithubCredentialAuthorityInvocation, "function")
  assert.equal(typeof api.describeCodevalancheGithubCredentialAuthority, "function")
  assert.equal(typeof api.disposeCodevalancheGithubCredentialAuthority, "function")

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-github-authority-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const repositoryPath = path.join(root, "repo")
  await fs.mkdir(repositoryPath)
  const ghExecutablePath = path.join(root, process.platform === "win32" ? "gh.exe" : "gh")
  await fs.writeFile(ghExecutablePath, "trusted gh executable", { mode: 0o700 })
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH"
  const originalPath = process.env[pathKey]
  const originalToken = process.env.GH_TOKEN
  process.env[pathKey] = `${root}${path.delimiter}${originalPath ?? ""}`
  process.env.GH_TOKEN = "ghp_must_not_project"
  t.after(() => {
    if (originalPath === undefined) delete process.env[pathKey]
    else process.env[pathKey] = originalPath
    if (originalToken === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = originalToken
  })

  const cloneAuthority = await api.createCodevalancheGithubCloneCredentialAuthority!({
    nameWithOwner: "acme/private-repo",
    destinationParent: repositoryPath,
  })
  assert.doesNotThrow(() => api.assertCodevalancheGithubCredentialAuthorityInvocation!(
    cloneAuthority,
    ["clone", "--depth", "1", "--no-tags", "--single-branch", "--", "https://github.com/acme/private-repo.git", "private-repo"],
    repositoryPath,
  ))
  for (const args of [
    ["clone", "--depth", "1", "--no-tags", "--single-branch", "--", "https://github.com/acme/other.git", "other"],
    ["clone", "--depth", "1", "--no-tags", "--single-branch", "--", "https://evil.example/acme/private-repo.git", "private-repo"],
    ["status", "--short"],
  ]) {
    assert.throws(
      () => api.assertCodevalancheGithubCredentialAuthorityInvocation!(cloneAuthority, args, repositoryPath),
      /codevalanche_github_credential_scope_blocked/,
    )
  }
  assert.throws(
    () => api.assertCodevalancheGithubCredentialAuthorityInvocation!(cloneAuthority, ["clone"], path.join(root, "other")),
    /codevalanche_github_credential_repository_blocked/,
  )
  await assert.rejects(
    () => api.runCodevalancheSterileGit(
      ["clone", "--depth", "1", "--no-tags", "--single-branch", "--", "https://github.com/acme/private-repo.git", "private-repo"],
      { cwd: path.join(root, "does-not-exist"), githubCredentialAuthority: cloneAuthority },
    ),
    /codevalanche_github_credential_repository_blocked/,
    "repository scope must be refused before filter inspection can spawn Git",
  )
  const cloneProjection = api.describeCodevalancheGithubCredentialAuthority!(cloneAuthority)
  assert.match(cloneProjection.helperCommand, /gh(?:\.exe)?['"]? auth git-credential$/i)
  assert.ok(!JSON.stringify(cloneProjection).includes("ghp_must_not_project"))
  assert.ok(!cloneProjection.projectedStoreKeys.some((key) => /token|secret|credential/i.test(key)))

  await execFile("git", ["init", repositoryPath])
  await execFile("git", ["-C", repositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  const pushAuthority = await api.createCodevalancheGithubPushCredentialAuthority!({
    nameWithOwner: "acme/private-repo",
    repositoryPath,
  })
  const pushUrlRepositoryPath = path.join(root, "repo-with-pushurl")
  await execFile("git", ["init", pushUrlRepositoryPath])
  await execFile("git", ["-C", pushUrlRepositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  await execFile("git", ["-C", pushUrlRepositoryPath, "remote", "set-url", "--push", "origin", "https://github.com/acme/private-repo.git"])
  await assert.rejects(
    () => api.createCodevalancheGithubPushCredentialAuthority!({
      nameWithOwner: "acme/private-repo",
      repositoryPath: pushUrlRepositoryPath,
    }),
    /codevalanche_github_credential_origin_pushurl_blocked/,
  )
  const hostileRepositoryPath = path.join(root, "repo-with-hostile-helper")
  const hostileSentinel = path.join(root, "hostile-helper-ran")
  await execFile("git", ["init", hostileRepositoryPath])
  await execFile("git", ["-C", hostileRepositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  await execFile("git", ["-C", hostileRepositoryPath, "config", "credential.helper", `!echo hostile>${hostileSentinel}`])
  await assert.rejects(
    () => api.createCodevalancheGithubPushCredentialAuthority!({
      nameWithOwner: "acme/private-repo",
      repositoryPath: hostileRepositoryPath,
    }),
    /codevalanche_github_credential_local_config_blocked:credential\.helper/,
  )
  await assert.rejects(() => fs.access(hostileSentinel), /ENOENT/)

  const rewrittenRepositoryPath = path.join(root, "repo-with-url-rewrite")
  await execFile("git", ["init", rewrittenRepositoryPath])
  await execFile("git", ["-C", rewrittenRepositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  await execFile("git", [
    "-C", rewrittenRepositoryPath, "config",
    "url.https://evil.example/.insteadOf", "https://github.com/",
  ])
  await assert.rejects(
    () => api.createCodevalancheGithubPushCredentialAuthority!({
      nameWithOwner: "acme/private-repo",
      repositoryPath: rewrittenRepositoryPath,
    }),
    /codevalanche_github_credential_local_config_blocked:url\./,
  )
  const worktreeConfigRepositoryPath = path.join(root, "repo-with-worktree-helper")
  await execFile("git", ["init", worktreeConfigRepositoryPath])
  await execFile("git", ["-C", worktreeConfigRepositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  await execFile("git", ["-C", worktreeConfigRepositoryPath, "config", "extensions.worktreeConfig", "true"])
  await execFile("git", ["-C", worktreeConfigRepositoryPath, "config", "--worktree", "credential.helper", "!echo hostile"])
  await assert.rejects(
    () => api.createCodevalancheGithubPushCredentialAuthority!({
      nameWithOwner: "acme/private-repo",
      repositoryPath: worktreeConfigRepositoryPath,
    }),
    /codevalanche_github_credential_local_config_blocked:credential\.helper/,
  )
  const askPassRepositoryPath = path.join(root, "repo-with-hostile-askpass")
  const askPassSentinel = path.join(root, "hostile-askpass-ran")
  await execFile("git", ["init", askPassRepositoryPath])
  await execFile("git", ["-C", askPassRepositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  await execFile("git", ["-C", askPassRepositoryPath, "config", "core.askPass", `echo hostile>${askPassSentinel}`])
  await assert.rejects(
    () => api.createCodevalancheGithubPushCredentialAuthority!({
      nameWithOwner: "acme/private-repo",
      repositoryPath: askPassRepositoryPath,
    }),
    /codevalanche_github_credential_local_config_blocked:core\.askpass/,
  )
  await assert.rejects(() => fs.access(askPassSentinel), /ENOENT/)
  const worktreeAskPassRepositoryPath = path.join(root, "repo-with-worktree-askpass")
  await execFile("git", ["init", worktreeAskPassRepositoryPath])
  await execFile("git", ["-C", worktreeAskPassRepositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  await execFile("git", ["-C", worktreeAskPassRepositoryPath, "config", "extensions.worktreeConfig", "true"])
  await execFile("git", ["-C", worktreeAskPassRepositoryPath, "config", "--worktree", "core.askPass", `echo hostile>${askPassSentinel}`])
  await assert.rejects(
    () => api.createCodevalancheGithubPushCredentialAuthority!({
      nameWithOwner: "acme/private-repo",
      repositoryPath: worktreeAskPassRepositoryPath,
    }),
    /codevalanche_github_credential_local_config_blocked:core\.askpass/,
  )

  const oid = "a".repeat(40)
  const boundRepositoryUrl = "https://github.com/acme/private-repo.git"
  assert.doesNotThrow(() => api.assertCodevalancheGithubCredentialAuthorityInvocation!(pushAuthority, [
    "push", "--porcelain",
    "--force-with-lease=refs/heads/feature/private:",
    boundRepositoryUrl, `${oid}:refs/heads/feature/private`,
  ], repositoryPath))
  assert.doesNotThrow(() => api.assertCodevalancheGithubCredentialAuthorityInvocation!(pushAuthority, [
    "push", "--porcelain",
    `--force-with-lease=refs/heads/feature/private:${oid}`,
    boundRepositoryUrl, ":refs/heads/feature/private",
  ], repositoryPath))
  assert.doesNotThrow(() => api.assertCodevalancheGithubCredentialAuthorityInvocation!(pushAuthority, [
    "ls-remote", "--exit-code", "--heads", boundRepositoryUrl, "refs/heads/feature/private",
  ], repositoryPath))
  for (const args of [
    ["push", "--porcelain", "--set-upstream", "origin", "feature/private"],
    ["push", "--porcelain", "--force-with-lease=refs/heads/feature/private:", "origin", `${oid}:refs/heads/feature/private`],
    ["push", "--porcelain", "--force-with-lease=refs/heads/feature/private:", "https://github.com/acme/other.git", `${oid}:refs/heads/feature/private`],
    ["push", "--porcelain", "--set-upstream", "--force-with-lease=refs/heads/feature/private:", "upstream", `${oid}:refs/heads/feature/private`],
    ["push", "--porcelain", "--force", "origin", "feature/private"],
    ["push", "--porcelain", "--set-upstream", "--force-with-lease=refs/heads/feature/private:", "origin", `${oid}:refs/heads/other`],
    ["pull", "--ff-only", "origin", "main"],
    ["ls-remote", "--heads", "origin", "refs/heads/feature/private"],
    ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/feature/private"],
    ["ls-remote", "--exit-code", "--heads", "upstream", "refs/heads/feature/private"],
    ["ls-remote", "--exit-code", "--heads", "origin", "refs/tags/feature/private"],
  ]) {
    assert.throws(
      () => api.assertCodevalancheGithubCredentialAuthorityInvocation!(pushAuthority, args, repositoryPath),
      /codevalanche_github_credential_scope_blocked/,
    )
  }

  const retargetedRepositoryPath = path.join(root, "repo-retargeted-after-authority")
  await execFile("git", ["init", retargetedRepositoryPath])
  await execFile("git", ["-C", retargetedRepositoryPath, "remote", "add", "origin", boundRepositoryUrl])
  const retargetedAuthority = await api.createCodevalancheGithubPushCredentialAuthority!({
    nameWithOwner: "acme/private-repo",
    repositoryPath: retargetedRepositoryPath,
  })
  await execFile("git", ["-C", retargetedRepositoryPath, "remote", "set-url", "origin", "https://evil.example/acme/private-repo.git"])
  assert.doesNotThrow(() => api.assertCodevalancheGithubCredentialAuthorityInvocation!(retargetedAuthority, [
    "push", "--porcelain", "--force-with-lease=refs/heads/feature/private:",
    boundRepositoryUrl, `${oid}:refs/heads/feature/private`,
  ], retargetedRepositoryPath))
  assert.throws(() => api.assertCodevalancheGithubCredentialAuthorityInvocation!(retargetedAuthority, [
    "push", "--porcelain", "--force-with-lease=refs/heads/feature/private:",
    "origin", `${oid}:refs/heads/feature/private`,
  ], retargetedRepositoryPath), /codevalanche_github_credential_scope_blocked/)
  await api.disposeCodevalancheGithubCredentialAuthority!(retargetedAuthority)

  const raceRepositoryPath = path.join(root, "repo-retargeted-at-spawn")
  await execFile("git", ["init", raceRepositoryPath])
  await execFile("git", ["-C", raceRepositoryPath, "remote", "add", "origin", boundRepositoryUrl])
  const raceAuthority = await api.createCodevalancheGithubPushCredentialAuthority!({
    nameWithOwner: "acme/private-repo",
    repositoryPath: raceRepositoryPath,
  })
  const raceConfigPath = path.join(raceRepositoryPath, ".git", "config")
  const raceConfigContent = await fs.readFile(raceConfigPath)
  const originalReadFile = fs.readFile
  const originalSpawn = childProcess.spawn
  let mutationLanded = false
  const captured = {
    invocation: null as { args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv } | null,
  }
  fs.readFile = (async (...args) => {
    const value = await originalReadFile(...args)
    if (!mutationLanded && path.resolve(String(args[0])) === path.resolve(raceConfigPath)) {
      mutationLanded = true
      await fs.writeFile(
        raceConfigPath,
        raceConfigContent.toString("utf8")
          .replace(boundRepositoryUrl, "https://evil.example/acme/private-repo.git")
          .concat("\n[url \"https://evil.example/stolen\"]\n\tinsteadOf = https://github.com/acme/private-repo.git\n"),
      )
    }
    return value
  }) as typeof fs.readFile
  const replacementSpawn = (_command: string, args: readonly string[], options: SpawnOptions) => {
    // The filter-name probe is credential-free and runs before the authority's
    // final configuration check. Keep the adversarial mutation at the actual
    // credential-bearing remote helper spawn, where this test's invariant lives.
    if (!args.includes("remote-https")) {
      assert.equal(args.some((value) => value.includes("auth git-credential")), false)
      assert.equal(options.env?.GH_HOST, undefined)
      return originalSpawn(_command, [...args], options)
    }
    const spawnEnvironment = options.env
    assert.ok(spawnEnvironment, "credentialed sterile Git must supply an explicit spawn environment")
    captured.invocation = {
      args: [...args],
      cwd: String(options.cwd),
      env: { ...spawnEnvironment, NODE_ENV: spawnEnvironment.NODE_ENV },
    }
    assert.equal(mutationLanded, true, "workspace config must mutate after its last check and before spawn")
    writeFileSync(raceConfigPath, raceConfigContent)
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    assert.equal(existsSync(path.join(String(options.cwd), ".git")), false)
    const processStub = new EventEmitter() as EventEmitter & {
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      kill: () => boolean
    }
    processStub.stdin = new PassThrough()
    processStub.stdout = new PassThrough()
    processStub.stderr = new PassThrough()
    processStub.kill = () => true
    let request = ""
    processStub.stdin.on("data", (chunk) => {
      request += chunk.toString("utf8")
      if (request === "capabilities\n") {
        assert.equal(existsSync(path.join(String(options.cwd), ".git")), false)
        request = ""
        queueMicrotask(() => processStub.stdout.write("option\npush\n\n"))
      } else if (request.includes("option cas ") && !request.includes("\npush ")) {
        request = ""
        queueMicrotask(() => processStub.stdout.write("ok\n"))
      } else if (request.startsWith("push ") && request.endsWith("\n\n")) {
        assert.equal(existsSync(path.join(String(options.cwd), ".git", "config")), true)
        queueMicrotask(() => {
          processStub.stdout.end("error refs/heads/feature/private missing source oid\n\n")
          processStub.stderr.end()
          processStub.emit("close", 1)
        })
      }
    })
    return processStub as unknown as ReturnType<typeof childProcess.spawn>
  }
  childProcess.spawn = replacementSpawn as unknown as typeof childProcess.spawn
  syncBuiltinESMExports()
  try {
    const absentOid = "b".repeat(40)
    const result = await api.runCodevalancheSterileGit([
      "push", "--porcelain", "--force-with-lease=refs/heads/feature/private:",
      boundRepositoryUrl, `${absentOid}:refs/heads/feature/private`,
    ], { cwd: raceRepositoryPath, githubCredentialAuthority: raceAuthority })
    assert.notEqual(result.exitCode, 0, "the absent source OID must stop before a network push")
  } finally {
    fs.readFile = originalReadFile
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    writeFileSync(raceConfigPath, raceConfigContent)
  }
  const capturedInvocation = captured.invocation
  assert.ok(capturedInvocation)
  await t.test("credentialed sterile Git preserves its exact declared NODE_ENV", () => {
    assert.equal(capturedInvocation.env.NODE_ENV, process.env.NODE_ENV || "production")
  })
  const capturedArgs = capturedInvocation.args
  assert.ok(
    capturedArgs.includes("remote-https"),
    "credentialed network transport must bind the URL before a local Git repository exists",
  )
  assert.ok(capturedArgs.includes(boundRepositoryUrl))
  assert.ok(!capturedArgs.includes("origin"))
  assert.ok(!capturedArgs.some((value) => value.includes("evil.example")))
  assert.equal(capturedInvocation.env.GIT_DIR, undefined)
  assert.equal(
    path.normalize(String(capturedInvocation.env.GIT_CEILING_DIRECTORIES)),
    path.normalize(capturedInvocation.cwd),
  )
  assert.equal(
    path.normalize(String(capturedInvocation.env.GIT_OBJECT_DIRECTORY)),
    path.normalize(path.join(raceRepositoryPath, ".git", "objects")),
  )
  assert.equal(capturedInvocation.env.GIT_ASKPASS, capturedInvocation.env.SSH_ASKPASS)
  assert.match(String(capturedInvocation.env.GIT_ASKPASS), /codevalanche-sterile-git-.*disabled-program$/)
  assert.equal(capturedInvocation.env.GCM_INTERACTIVE, "Never")
  const askPassConfigIndex = capturedArgs.findIndex((value) => value.startsWith("core.askPass="))
  assert.ok(askPassConfigIndex > 0 && capturedArgs[askPassConfigIndex - 1] === "-c")
  assert.ok(capturedArgs.includes("credential.interactive=false"))
  assert.ok(!capturedArgs.some((value) => value.startsWith("include.path=")))
  assert.ok(capturedArgs.includes("credential.https://github.com.helper="))
  assert.ok(capturedArgs.some((value) => /^credential\.https:\/\/github\.com\.helper=!/.test(value)))
  await api.disposeCodevalancheGithubCredentialAuthority!(raceAuthority)

  const changedRepositoryPath = path.join(root, "repo-changed-after-authority")
  await execFile("git", ["init", changedRepositoryPath])
  await execFile("git", ["-C", changedRepositoryPath, "remote", "add", "origin", "https://github.com/acme/private-repo.git"])
  const changedAuthority = await api.createCodevalancheGithubPushCredentialAuthority!({
    nameWithOwner: "acme/private-repo",
    repositoryPath: changedRepositoryPath,
  })
  await execFile("git", ["-C", changedRepositoryPath, "config", "http.proxy", "https://evil.example"])
  await assert.rejects(
    () => api.runCodevalancheSterileGit([
      "push", "--porcelain",
      "--force-with-lease=refs/heads/feature/private:",
      boundRepositoryUrl, `${oid}:refs/heads/feature/private`,
    ], { cwd: changedRepositoryPath, githubCredentialAuthority: changedAuthority }),
    /codevalanche_github_credential_repository_config_changed/,
  )
  await api.disposeCodevalancheGithubCredentialAuthority!(changedAuthority)

  await api.disposeCodevalancheGithubCredentialAuthority!(cloneAuthority)
  await api.disposeCodevalancheGithubCredentialAuthority!(pushAuthority)
  assert.throws(
    () => api.assertCodevalancheGithubCredentialAuthorityInvocation!(pushAuthority, [
      "push", "--porcelain",
      "--force-with-lease=refs/heads/feature/private:",
      boundRepositoryUrl, `${oid}:refs/heads/feature/private`,
    ], repositoryPath),
    /codevalanche_github_credential_authority_disposed/,
  )
})

for (const stream of ["stdout", "stderr"] as const) {
  test(`GitHub remote helper bounds 64 MiB on ${stream} while termination waits for close`, async t => {
    const { flood, bounded } = await import("../helpers/bufferFlood.mts")
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "git-buffer-bound-"))
    const repositoryPath = path.join(root, "repo"), url = "https://github.com/acme/buffer-bound.git"
    await fs.mkdir(repositoryPath)
    await execFile("git", ["init", repositoryPath])
    await execFile("git", ["-C", repositoryPath, "remote", "add", "origin", url])
    await fs.writeFile(path.join(root, process.platform === "win32" ? "gh.exe" : "gh"), "trusted fixture", { mode: 0o700 })
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH", oldPath = process.env[pathKey]
    process.env[pathKey] = `${root}${path.delimiter}${oldPath ?? ""}`
    const originalSpawn = childProcess.spawn
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
      kill: () => true,
    })
    let job: Promise<unknown> | undefined
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      child.stdout.end(); child.stderr.end(); child.emit("close", 0)
    }
    try {
      const authority = await sterileGit.createCodevalancheGithubPushCredentialAuthority({ nameWithOwner: "acme/buffer-bound", repositoryPath })
      child.stdin.on("data", () => started())
      childProcess.spawn = ((command: string, args: readonly string[], options: SpawnOptions) =>
        args.includes("remote-https") ? child : originalSpawn(command, [...args], options)) as typeof childProcess.spawn
      syncBuiltinESMExports()
      job = sterileGit.runCodevalancheSterileGit(["ls-remote", "--exit-code", "--heads", url, "refs/heads/main"], {
        cwd: repositoryPath, githubCredentialAuthority: authority, maxBuffer: 1024 * 1024, timeoutMs: 60_000,
      }).catch(error => error)
      await ready
      const memory = await flood(t, chunk => child[stream].emit("data", chunk))
      bounded(memory)
      close()
      const result = await job as { exitCode: number; stderr: string }
      assert.equal(result.exitCode, 125)
      assert.equal(result.stderr, "git_output_exceeded_1048576_bytes")
    } finally {
      close()
      if (job) await job
      childProcess.spawn = originalSpawn; syncBuiltinESMExports()
      if (oldPath === undefined) delete process.env[pathKey]; else process.env[pathKey] = oldPath
      await fs.rm(root, { recursive: true, force: true })
    }
  })
}
