// L8 - module `load` hook that applies textual mutations to product modules WITHOUT editing the worktree.
// Env: L8_MUTATIONS = JSON array of { file: "lib/foo.ts" (repo-relative suffix), find: "<exact text>", replace: "<text>", all?: boolean }
// A mutation whose `find` text is not present throws (so a stale mutation can never look like a surviving one).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const mutations = JSON.parse(process.env.L8_MUTATIONS || '[]')
const applied = new Set()

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context)
  if (!url.startsWith('file:') || result.source == null) return result
  const path = fileURLToPath(url).replace(/\\/g, '/')
  let text = null
  for (const [index, mutation] of mutations.entries()) {
    if (!path.endsWith('/' + mutation.file) && !path.endsWith(mutation.file)) continue
    if (text === null) text = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8')
    if (!text.includes(mutation.find)) {
      throw new Error(`L8 mutation #${index} did not match in ${mutation.file}: ${JSON.stringify(mutation.find).slice(0, 120)}`)
    }
    text = mutation.all ? text.split(mutation.find).join(mutation.replace) : text.replace(mutation.find, () => mutation.replace)
    applied.add(index)
    process.stderr.write(`[L8-mutation] applied #${index} to ${mutation.file}\n`)
  }
  if (text === null) return result
  return { ...result, source: text, shortCircuit: true }
}
