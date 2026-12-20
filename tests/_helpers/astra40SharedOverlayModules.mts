import path from 'node:path'
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB, CODEVALANCHE_TEST_REPO_ROOT } from './codevalancheChromiumComponentBundle.mts'

/** Legacy explicit browser registries use the same real overlay modules and React instance. */
export async function sharedOverlayModules() {
  const modules: Record<string,string> = {}
  await buildCodevalancheChromiumBundle({
    entry: `import '@/components/ui/dialog';import '@/components/ui/dropdown-menu';import '@/components/ui/transient-panel';`,
    stubsBySpec: {'lucide-react': CODEVALANCHE_ICON_STUB},
    stubsByModule: {'lib/localization/codevalancheLocalizationRuntime': 'exports.useCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";'},
  },modules)
  for(const file of ['dialog','dropdown-menu','transient-panel']) modules[`@/components/ui/${file}`]=`module.exports=require(${JSON.stringify(path.join(CODEVALANCHE_TEST_REPO_ROOT,`components/ui/${file}.tsx`))});`
  return modules
}
