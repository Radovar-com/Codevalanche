import path from 'node:path'
import { buildCodevalancheChromiumBundle, CODEVALANCHE_TEST_REPO_ROOT } from './codevalancheChromiumComponentBundle.mts'

/** Keep newly shared renderer dependencies real in older strict registries. */
export async function buildSharedBrowserDependencies(): Promise<Record<string, string>> {
  const modules: Record<string, string> = {}
  const roots = [
    '@/components/ui/screen-states',
    '@/app/studio/_components/codevalancheVisualProofClient.ts',
    '@/lib/ui/browserTimer.ts',
    '@/lib/agent/codevalancheAgentRunSteps.ts',
  ]
  await buildCodevalancheChromiumBundle({ entry: roots.map(id => `require(${JSON.stringify(id)});`).join('\n') }, modules)
  const aliases = new Map<string, string | null>()
  const root = path.resolve(CODEVALANCHE_TEST_REPO_ROOT) + path.sep
  for (const id of Object.keys(modules)) {
    if (!id.startsWith(root) || id.split(path.sep).includes('node_modules') || !/\.tsx?$/u.test(id)) continue
    const relative = path.relative(root, id).split(path.sep).join('/')
    const short = './' + path.basename(id)
    for (const alias of [`@/${relative}`, `@/${relative.replace(/\.tsx?$/u, '')}`, short, short.replace(/\.tsx?$/u, ''),
      ...['../', '../../', '../../../', '../../../../'].map(prefix => prefix + relative)]) {
      aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== id ? null : id)
    }
  }
  for (const [alias, id] of aliases) {
    if (id !== null) modules[alias] = `module.exports = require(${JSON.stringify(id)});`
  }
  return modules
}
