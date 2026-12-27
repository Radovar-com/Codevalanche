import type { z } from 'zod'
import type { githubTaskImport } from '../../../generated/contracts/workspace-routes/github-task.ts'
import type { GithubTaskTarget } from './githubTaskInput.ts'

export type GithubTaskImport = Omit<z.infer<typeof githubTaskImport>, 'target'> & { target: GithubTaskTarget }
