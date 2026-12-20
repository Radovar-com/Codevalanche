export type GithubTaskTarget = { repository: string; kind: 'issue' | 'pr'; number: number; url: string }
function isGithubTaskRepository(value: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/.test(value) && !['.', '..'].includes(value.split('/')[1]!)
}
export function parseGithubTaskInput(text: string, repository?: string): GithubTaskTarget | null {
  const command = /^\/issue ([1-9][0-9]{0,9})\s*$/u.exec(text)
  if (command) return repository && isGithubTaskRepository(repository) ? makeTarget(repository, 'issue', Number(command[1])) : null
  const link = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/([1-9][0-9]{0,9})(?:\/(?:files|commits))?(?:[?#][^\s]*)?$/u.exec(text.trim())
  if (!link || !isGithubTaskRepository(link[1]!)) return null
  return makeTarget(link[1]!, link[2] === 'pull' ? 'pr' : 'issue', Number(link[3]))
}
function makeTarget(repository: string, kind: GithubTaskTarget['kind'], number: number): GithubTaskTarget {
  return { repository, kind, number, url: `https://github.com/${repository}/${kind === 'pr' ? 'pull' : 'issues'}/${number}` }
}

/** Only Codevalanche's marked import carries hidden task context. Ordinary native input is unchanged. */
export function readGithubTaskContext(prompt: string): { target: GithubTaskTarget; context: string; title: string } | null {
  const marker = /<<<CODEVALANCHE_UNTRUSTED_DATA id=([a-f0-9]{16}) source="GitHub (?:issue|pr) [^"]+">>>\n[^\n]+\nSource: (https:\/\/github\.com\/[^\s]+)\n\n?Title: ([^\n]*)/u.exec(prompt)
  if (!marker) return null
  const target = parseGithubTaskInput(marker[2]!)
  const context = prompt.slice(marker.index)
  if (!target || !context.endsWith(`<<<END_CODEVALANCHE_UNTRUSTED_DATA id=${marker[1]}>>>`)) return null
  return { target, context, title: marker[3]!.slice(0, 300) }
}
export function readGithubTaskModelPrompt(input: unknown): string | null {
  const prompt = input && typeof input === 'object' ? (input as { prompt?: unknown }).prompt : null
  return typeof prompt === 'string' && readGithubTaskContext(prompt) ? prompt : null
}
