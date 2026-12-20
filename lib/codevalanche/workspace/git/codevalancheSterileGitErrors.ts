import type { CodevalancheSterileGitResult } from "./codevalancheGithubBoundRemoteHelper.ts"

export class CodevalancheSterileGitError extends Error {
  readonly code: number
  readonly stdout: string
  readonly stderr: string

  constructor(result: CodevalancheSterileGitResult) {
    super(result.stderr || result.stdout || `git exited ${result.exitCode}`)
    this.name = "CodevalancheSterileGitError"
    this.code = result.exitCode
    this.stdout = result.stdout
    this.stderr = result.stderr
  }
}

export class CodevalancheGitExternalFilterBlockedError extends CodevalancheSterileGitError {
  readonly failureCode = "external_filter_blocked"
  constructor(result: CodevalancheSterileGitResult) {
    super(result)
    this.name = "CodevalancheGitExternalFilterBlockedError"
    const names = result.stderr.split("\n", 1)[0].slice("codevalanche_git_external_filter_blocked:".length).split(",")
    this.message = describeUnsupportedGitFilters(names)
  }
}

export function describeUnsupportedGitFilters(names: string[]): string {
  const drivers = [...new Set(names.map((name) => name.match(/^filter\.(.+)\.(?:clean|smudge|process)(?:\(user-level\))?$/i)?.[1] ?? name))]
  return `This repository requires Git filters (${drivers.join(", ")}). Codevalanche cannot run these filters safely. Use your Git client for this operation.`
}

export class CodevalancheGitVersionUnsupportedError extends Error {
  readonly code = "git_version_unsupported"
  readonly minimumVersion = "2.25.0"
  readonly installedVersion: string
  constructor(installedVersion: string) {
    super(`Git 2.25.0 or later is required. Installed version: ${installedVersion}. Update Git and try again.`)
    this.installedVersion = installedVersion
    this.name = "CodevalancheGitVersionUnsupportedError"
  }
}
