import { z } from 'zod'
import { githubTaskImport, githubTaskPosted, githubTaskRead, githubTaskRefused } from '../../../lib/generated/contracts/workspace-routes/github-task.ts'
import type { GithubTaskImport } from '../../../lib/codevalanche/workspace/git/githubTask.ts'
import { parseGithubTaskInput } from '../../../lib/codevalanche/workspace/git/githubTaskInput.ts'
import { readFields } from '../../../lib/core/keepExtras.ts'

// The address alone names the task; a damaged note about missing files never hides the task itself.
const task = readFields(githubTaskImport, {
  target: githubTaskImport.shape.target.pick({ url: true, kind: true }),
  truncated: z.unknown().optional().transform(value => value === true),
  unavailableFiles: z.array(z.unknown()).catch([]).transform(files => files.filter((file): file is string => typeof file === 'string')),
})
const read = readFields(githubTaskRead, { task })

/** A task that can be shown whole, or the engine's reason; an unknown reason stays for the caller to word. */
export function readGithubTaskReply(value: unknown): { task: GithubTaskImport } | { task: null; code: string } {
  const answer = read.safeParse(value).data?.task
  const target = answer ? parseGithubTaskInput(answer.target.url) : null
  if (answer && target?.kind === answer.target.kind) return { task: { ...answer, target } }
  return { task: null, code: githubTaskRefused.pick({ code: true }).safeParse(value).data?.code ?? '' }
}

/** Only a plain yes counts as posted. */
export function readGithubTaskPosted(value: unknown): boolean {
  return githubTaskPosted.safeParse(value).success
}
