import type { GithubTaskTarget } from './githubTaskInput.ts'

export type GithubTaskImport = { target: GithubTaskTarget; title: string; context: string; truncated: boolean; unavailableFiles: string[] }
