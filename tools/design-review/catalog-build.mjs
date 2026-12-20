import {catalogInventorySummary} from './catalog-inventory.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import {scanCodevalancheSharedUi} from '../../scripts/verify-codevalanche-shared-ui.mjs';
import {catalogSourceFingerprint} from './catalog-discovery.mjs';
import {publishCatalogArtifacts} from './catalog-artifact-publication.mjs';

export const catalogRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const commonGitDirectory=execFileSync('git',['rev-parse','--path-format=absolute','--git-common-dir'],{cwd:catalogRepo,encoding:'utf8'}).trim();
const workspace=path.dirname(path.dirname(commonGitDirectory));
export const catalogHistoryDirectory=path.join(workspace,'_audit/ui-design-review-20261002');
export const catalogDefaultOutput=path.join(workspace,'_audit/ui-library-conformance-20261003/catalog');
export function catalogOutputDirectory(output) {
  const absolute=path.resolve(output);
  const relative=path.relative(catalogHistoryDirectory,absolute);
  if(relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative)))throw new Error('Catalog output cannot replace the approved historical review.');
  return absolute;
}
const directionBoundary = `const React=require('react');const read=()=>document.documentElement.dir==='rtl'?'rtl':'ltr';exports.readCodevalancheTextDirection=read;exports.useCodevalancheTextDirection=()=>React.useSyncExternalStore(listener=>{const observer=new MutationObserver(listener);observer.observe(document.documentElement,{attributes:true,attributeFilter:['dir']});return()=>observer.disconnect();},read,()=> 'ltr');`;

// Mirror only the real reduced-media declarations for a voluntary preview
// setting. Native OS prefers-reduced-motion still applies independently.
export function catalogReducedCss(css) {
  const result = postcss.root();
  postcss.parse(css).walkAtRules('media', media => {
    if (media.params.replaceAll(/\s/g, '') !== '(prefers-reduced-motion:reduce)') return;
    media.walkRules(rule => {
      const clone = rule.clone();
      clone.selectors = rule.selectors.map(selector =>
        /^(?:html|:root)$/.test(selector) ? 'html[data-catalog-reduce="true"]' :
        selector.startsWith(':root') ? selector.replace(':root','html[data-catalog-reduce="true"]') :
        'html[data-catalog-reduce="true"] '+selector);
      result.append(clone);
    });
  });
  return result.toString();
}

export async function buildCatalog({output=catalogDefaultOutput, persist=true, beforeCommit}={}) {
  output=catalogOutputDirectory(output);
  const sourceFingerprint=await catalogSourceFingerprint(catalogRepo);
  const {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} = await import(pathToFileURL(path.join(catalogRepo,'tests/_helpers/codevalancheChromiumComponentBundle.mts')));
  const entry = `import {runCatalog} from './tools/design-review/catalog-fixture.tsx';runCatalog();`;
  const script = await buildCodevalancheChromiumBundle({entry,stubsByModule:{'lib/localization/codevalancheLocalizationRuntime':directionBoundary,'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}});
  const cssPath=path.join(catalogRepo,'app/globals.css');
  const fixturePath=path.join(catalogRepo,'tools/design-review/catalog-fixture.tsx').replaceAll('\\','/');
  const source=(await fs.readFile(cssPath,'utf8'))+`\n@source ${JSON.stringify(fixturePath)};\n`;
  const productCss=(await postcss([tailwind({optimize:false})]).process(source,{from:cssPath})).css;
  const canvasCss=await fs.readFile(path.join(catalogRepo,'tools/design-review/catalog.css'),'utf8');
  const css=productCss+'\n'+catalogReducedCss(productCss)+'\n'+canvasCss;
  const report=await scanCodevalancheSharedUi({root:catalogRepo});
  if(sourceFingerprint!==await catalogSourceFingerprint(catalogRepo))throw new Error('Catalog sources changed during the build; rebuild the current source.');
  const candidateId=createHash('sha256').update(script).update(css).digest('hex').slice(0,16);
  const git=(...args)=>execFileSync('git',args,{cwd:catalogRepo,encoding:'utf8'}).trim();
  const manifest={
    schemaVersion:1,candidateId,sourceFingerprint,createdAt:new Date().toISOString(),
    source:{head:git('rev-parse','HEAD'),branch:git('branch','--show-current'),dirty:git('status','--short').split(/\r?\n/).filter(Boolean)},
    inventory:catalogInventorySummary(report),
    families:['Button','Switch','Input','Textarea','SearchField','SegmentedControl','DropdownMenu','ContextMenu','Select','Dialog','ConfirmDialog','Tooltip','Spinner','Skeleton'],
    adapters:['app/_components/CenterControls.tsx','app/studio/_components/CodevalancheStudioPanelToggleButton.tsx'],
    boundaries:[{module:'lib/localization/codevalancheLocalizationRuntime',reason:'Document direction is local to the preview; no application preference/persistence owner is mounted.'},{module:'lib/localization/codevalancheStudioLocalization',reason:'Adapters read English Studio copy; no language preference owner is mounted.'}],
    limits:['Current compiled UI sources, not a live Electron application.','Callbacks use local fixture state; no backend, Git, authentication, installer, updater or agent execution.','Static reachability/adoption inventory is not proof of all mounted product branches.','The approved 21 Before/After snapshots are maintained separately.','The Density radio is a local SegmentedControl demonstration; it does not apply density to the catalog.','The dark toggle uses the stylesheet fallback, not the full Appearance projection (tokens, typography, density) of a standard profile; the catalog does not prove parity with it.','Declared families are not evidence levels: a family listed here is not thereby compiled, mounted, visually inspected or natively verified.'],
  };
  const prelude=`window.CODEVALANCHE_CATALOG=${JSON.stringify(manifest).replaceAll('<','\\u003c')};window.__catalogUnexpectedRequests=[];const deny=url=>{window.__catalogUnexpectedRequests.push(String(url));throw new Error('Catalog request forbidden: '+url)};window.fetch=async url=>deny(url);window.XMLHttpRequest=function(){deny('XMLHttpRequest')};window.WebSocket=function(url){deny(url)};`;
  const html=`<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codevalanche · Componente comune</title><link rel="stylesheet" href="/catalog.css"></head><body><div id="root"></div><script>${prelude}</script><script>${script.replaceAll('</script','<\\/script')}</script></body></html>`;
  let published=null;
  if(persist){
    await fs.mkdir(output,{recursive:true});
    // One commit point: content-addressed artifacts first, manifest.json last
    // (catalog-artifact-publication.mjs).
    published=await publishCatalogArtifacts(output,{manifest,files:{'index.html':html,'catalog.css':css,'source-inventory.json':JSON.stringify(report,null,2)+'\n'},beforeCommit});
  }
  return {output,manifest,published,html,css,script};
}
