import { readGithubTaskContext, type GithubTaskTarget } from '../../../lib/codevalanche/workspace/git/githubTaskInput.ts'
export function githubTaskImportReplacesDraft(input: { owner: string; currentOwner: string; draft: string; currentDraft: string }): boolean {
  return input.owner === input.currentOwner && input.draft === input.currentDraft
}
export function githubTaskCompletedSource(run: { status: string; prompt?: string; githubTaskSource?: GithubTaskTarget } | null | undefined): GithubTaskTarget | null {
  if (!run || !['completed', 'completed_with_warnings', 'finished'].includes(run.status)) return null
  const source = run.githubTaskSource ?? readGithubTaskContext(run.prompt ?? '')?.target
  return source?.kind === 'issue' || source?.kind === 'pr' ? source : null
}
