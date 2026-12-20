import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import ts from 'typescript';
import {sceneCss} from './scene-css.mjs';

if(process.argv.includes('--catalog')) {
  const {buildCatalog}=await import('./catalog-build.mjs');
  const at=process.argv.indexOf('--output');
  const result=await buildCatalog(at<0?{}:{output:path.resolve(process.argv[at+1])});
  console.log(JSON.stringify({output:result.output,candidateId:result.manifest.candidateId,inventory:result.manifest.inventory}));
  process.exit(0);
}

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const lot=process.argv.includes('--lot')?process.argv[process.argv.indexOf('--lot')+1]:'composer';
const lotSources={
  composer:{baseline:'a3f0b082c58dde55e18454278f2c0f5a68139b2c',sourceRef:'d32019e57bec11cd9e019a0e0dc32d30d881227b'},
  panels:{baseline:'d32019e57bec11cd9e019a0e0dc32d30d881227b',sourceRef:'26497acd06742354c7ba6ee68499679d6c179cef'},
  settings:{baseline:'26497acd06742354c7ba6ee68499679d6c179cef',sourceRef:'aac0e58dfbec0ad613bb829a82278bc80d6e5685'},
  response:{baseline:'aac0e58dfbec0ad613bb829a82278bc80d6e5685',sourceRef:'ef204c7f7b999e186b22c497fd2350ee50d7e01e'},
  menus:{baseline:'ef204c7f7b999e186b22c497fd2350ee50d7e01e',sourceRef:'af96306af49b9d870f14ed808da8f16bcacd16e8'},
  controls:{baseline:'af96306af49b9d870f14ed808da8f16bcacd16e8',sourceRef:'0de0923be4b6a0b498878161701aef88b5fd4313'},
  dialogs:{baseline:'31cae449dd17283235e98272ea0c9d9cd1d295ff',sourceRef:'bc8ea0e07129e78894d3d676c1499e7dbbe6880d'},
  feedback:{baseline:'bc8ea0e07129e78894d3d676c1499e7dbbe6880d',sourceRef:'6e117cc132c250a600f8cfb11b9709812608efd9',renderedCandidateId:'163b29f2886c3ffd'},
  notices:{baseline:'6e117cc132c250a600f8cfb11b9709812608efd9',sourceRef:'2d2c25b43571a32af78edd53b0607c810848f6be'},
  activity:{baseline:'2d2c25b43571a32af78edd53b0607c810848f6be',sourceRef:'25e3c19b916ea2153047c49fa24bb9e6a9295161'},
  plan:{baseline:'25e3c19b916ea2153047c49fa24bb9e6a9295161',sourceRef:'f1d4b660f10066829bff6e264fdaa82d9aadbcee'},
  attachments:{baseline:'25e3c19b916ea2153047c49fa24bb9e6a9295161',sourceRef:'f1d4b660f10066829bff6e264fdaa82d9aadbcee'},
  recovery:{baseline:'25e3c19b916ea2153047c49fa24bb9e6a9295161',sourceRef:'f1d4b660f10066829bff6e264fdaa82d9aadbcee'},
  files:{baseline:'034bb20648bbdb77bd71243d8d0bb9934af64dd7',sourceRef:'6c67f2acc7b796acf4cc303e1a8b892b8decbe79',renderedCandidateId:'3ca29b261ec0835a'},
  'git-review':{baseline:'e8e6315779f863ff3b8580bf565ec8b569510521',sourceRef:'f48de89346e5405ed8d66cac715672e90affa9a5',renderedCandidateId:'671ea5b0693859f3'},
  'workspace-tools':{baseline:'e8e6315779f863ff3b8580bf565ec8b569510521',sourceRef:'f48de89346e5405ed8d66cac715672e90affa9a5',renderedCandidateId:'3f697014a3e23543'},
  auxiliary:{baseline:'e8e6315779f863ff3b8580bf565ec8b569510521',sourceRef:'f48de89346e5405ed8d66cac715672e90affa9a5',renderedCandidateId:'067107c09ceb6321'},
  navigation:{baseline:'e8e6315779f863ff3b8580bf565ec8b569510521',sourceRef:'5c7c9da9c35f599b357ac499f68a3c6f3a4d63d5'},
  'ai-settings':{baseline:'e8e6315779f863ff3b8580bf565ec8b569510521',sourceRef:'5c7c9da9c35f599b357ac499f68a3c6f3a4d63d5'},
  'secondary-settings':{baseline:'e8e6315779f863ff3b8580bf565ec8b569510521',sourceRef:'5c7c9da9c35f599b357ac499f68a3c6f3a4d63d5'},
  preview:{baseline:'e8e6315779f863ff3b8580bf565ec8b569510521',sourceRef:'f6059f4e874c5a79d69f849e85bdf15ec6449f27',renderedCandidateId:'cea40f9c339f34b0'},
};
if(!Object.hasOwn(lotSources,lot))throw Error('Lot necunoscut.');
const {baseline,sourceRef}=lotSources[lot];
const rootOutput=path.resolve(repo,'../../_audit/ui-design-review-20261002');
const output=path.join(rootOutput,lot);
await fs.mkdir(output,{recursive:true});
if(lotSources[lot].renderedCandidateId) {
  const saved=JSON.parse(await fs.readFile(path.join(output,'manifest.json'),'utf8'));
  if(saved.candidate.id===lotSources[lot].renderedCandidateId&&saved.candidate.sourceSnapshot===sourceRef){console.log(lot+' review: snapshot-ul evaluat este păstrat, fără schimbarea deciziei.');process.exit(0);}
}
if(sourceRef) {
  try {
    const saved=JSON.parse(await fs.readFile(path.join(output,'manifest.json'),'utf8'));
    const approval=JSON.parse(await fs.readFile(path.join(rootOutput,lot+'-approval.json'),'utf8'));
    if(saved.candidate.id===approval.approvedCandidateId&&saved.candidate.sourceSnapshot===sourceRef){console.log(lot+' aprobat: snapshot-ul înghețat este păstrat.');process.exit(0);}
  } catch(error){if(error.code!=='ENOENT')throw error;}
}
const git=(ref,file)=>execFileSync('git',['show',`${ref}:${file}`],{cwd:repo,encoding:'utf8',stdio:'pipe'});
const existsAt=(ref,file)=>{try{execFileSync('git',['cat-file','-e',`${ref}:${file}`],{cwd:repo,stdio:'ignore'});return true;}catch{return false;}};
const compile=(file,source)=>ts.transpileModule(source,{fileName:file,compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText.replace(/require\((['"])(\.[^'"]+)\1\)/g,(_,q,rel)=>`require(${q}@/${path.posix.normalize(path.posix.join(path.posix.dirname(file),rel))}${q})`);
const {buildCodevalancheChromiumBundle}=await import(pathToFileURL(path.join(repo,'tests/_helpers/codevalancheChromiumComponentBundle.mts')));
const {CODEVALANCHE_LOCALE_BUNDLE_RO:roBundle}=await import(pathToFileURL(path.join(repo,'lib/localization/bundles/ro.ts')));
const copy=roBundle.messages;
const translator=`const copy=${JSON.stringify(copy)};function t(key,values){let text=copy[key];if(text&&typeof text==='object')text=text[new Intl.PluralRules('ro').select(Number(values?.count??0))]??text.other;if(typeof text!=='string')return key;for(const [k,v]of Object.entries(values||{}))text=text.split('{'+k+'}').join(String(v));return text;}exports.translateCodevalancheStudio=t;exports.translateCodevalancheStudioMessage=t;exports.useCodevalancheStudioTranslator=()=>t;exports.useCodevalancheStudioLocalization=()=>({locale:'ro',t});`;
const common={
  'lib/localization/codevalancheStudioLocalization':translator,
  'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";',
  'app/studio/_components/CodevalancheStudioCompanionMount':'exports.CodevalancheStudioCompanionMount=()=>null;',
  'app/studio/_components/CodevalancheComposerVoiceMode':'exports.CodevalancheComposerVoiceMode=props=>props.renderIdle({start:()=>{},shortcutLabel:"Audio indisponibil în preview",noticeId:undefined});',
};
if(['settings','ai-settings','secondary-settings','auxiliary'].includes(lot)) {
  const settingsTranslator=translator+`exports.translateCodevalancheSettings=t;exports.createCodevalancheSettingsMessage=(key,values)=>values?{key,values}:{key};exports.translateCodevalancheSettingsMessage=(message)=>t(message.key,message.values);exports.formatCodevalancheSettingsNumber=value=>new Intl.NumberFormat('ro-RO').format(value);exports.formatCodevalancheSettingsDateTime=value=>new Intl.DateTimeFormat('ro-RO',{dateStyle:'short',timeStyle:'short'}).format(new Date(value));exports.formatCodevalancheSettingsRelativeTime=()=>'';`;
  common['lib/localization/codevalancheSettingsLocalization']=settingsTranslator;
  common['lib/localization/codevalancheLocalizationRuntime']=translator+`const snapshot={locale:'ro',translator:{locale:'ro',formattingLocale:'ro-RO',t},presentation:{locale:'ro',timeFormat:'24-hour',timeZone:'Europe/Helsinki'},systemLocales:['ro-RO'],timeZone:'Europe/Helsinki'};exports.useCodevalancheLocalization=()=>snapshot;exports.getCodevalancheLocalizationSnapshot=()=>snapshot;exports.getCodevalancheLocalizationServerSnapshot=()=>snapshot;exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";`;
}
if(lot==='git-review') {
  common['lib/localization/codevalancheStudioLocalization']=translator+'exports.formatCodevalancheStudioNumber=value=>new Intl.NumberFormat("ro-RO").format(value);exports.readCodevalancheStudioFormattingLocale=()=>"ro-RO";';
  common['lib/localization/codevalancheLocalizationRuntime']='exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";exports.getCodevalancheLocalizationSnapshot=()=>({translator:{formattingLocale:"ro-RO"}});';
}
if(lot==='activity') {
  common['lib/localization/codevalancheStudioLocalization']=translator+'exports.readCodevalancheStudioFormattingLocale=()=>"ro-RO";';
  common['lib/localization/codevalancheLocalizationRuntime']='exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";exports.getCodevalancheLocalizationSnapshot=()=>({translator:{formattingLocale:"ro-RO"}});';
  common['lib/ui/codevalancheAppearanceRuntime']='exports.useCodevalancheAppearance=()=>({state:{timestampFormat:"24-hour"}});';
}
const directionRuntime=`const React=require('react');const readDirection=()=>document.documentElement.dir==='rtl'?'rtl':'ltr';exports.readCodevalancheTextDirection=readDirection;exports.useCodevalancheTextDirection=()=>React.useSyncExternalStore(listener=>{const observer=new MutationObserver(listener);observer.observe(document.documentElement,{attributes:true,attributeFilter:['dir']});return()=>observer.disconnect();},readDirection,()=> 'ltr');`;
common['lib/localization/codevalancheLocalizationRuntime']+=directionRuntime;
let extra={};
if(lot==='panels')extra=(await import('data:text/javascript,'+encodeURIComponent(git(sourceRef,'tools/design-review/panels-boundaries.mjs')))).boundaries;
if(lot==='settings')extra=(await import('data:text/javascript,'+encodeURIComponent(git(sourceRef,'tools/design-review/settings-boundaries.mjs')))).boundaries;
if(lot==='response')extra=(await import('data:text/javascript,'+encodeURIComponent(git(sourceRef,'tools/design-review/response-boundaries.mjs')))).boundaries;
for(const name of ['navigation','ai-settings','secondary-settings','git-review','workspace-tools','auxiliary'])if(lot===name){const file='tools/design-review/'+name+'-boundaries.mjs';const source=sourceRef?git(sourceRef,file):await fs.readFile(path.join(repo,file),'utf8');extra=(await import('data:text/javascript,'+encodeURIComponent(source))).boundaries;}
const diffArgs=['diff',baseline,...(sourceRef?[sourceRef]:[]),'--name-only','--','app','components','hooks','lib'];
const tracked=execFileSync('git',diffArgs,{cwd:repo,encoding:'utf8',stdio:'pipe'}).trim().split(/\r?\n/).filter(Boolean);
const untracked=sourceRef?[]:execFileSync('git',['ls-files','--others','--exclude-standard','--','app','components','hooks','lib'],{cwd:repo,encoding:'utf8',stdio:'pipe'}).trim().split(/\r?\n/).filter(Boolean);
const changed=[...new Set([...tracked,...untracked])];
const beforeModules={},afterModules={};
const beforeSourceDirectory=path.join(output,'before-sources');
for(const file of changed.filter(file=>/\.(tsx|ts)$/.test(file))) {
  if(existsAt(baseline,file)) {
    const historicalSource=git(baseline,file);
    beforeModules[file.replace(/\.(tsx|ts)$/,'')]=compile(file,historicalSource);
    const historicalPath=path.join(beforeSourceDirectory,file);
    await fs.mkdir(path.dirname(historicalPath),{recursive:true});
    await fs.writeFile(historicalPath,historicalSource);
  }
  if(sourceRef)afterModules[file.replace(/\.(tsx|ts)$/,'')]=compile(file,git(sourceRef,file));
}
const fixturePath=`tools/design-review/${lot==='composer'?'fixture':lot+'-fixture'}.tsx`;
let fixture=sourceRef?git(sourceRef,fixturePath):await fs.readFile(path.join(repo,fixturePath),'utf8');
if(lot==='composer') {
  fixture=fixture.replace("driverId:'codex',harnessId:'codex'","driverId:'openai',harnessId:'codex'").replace("driverId:'anthropic-cli',harnessId:'claude-code'","driverId:'anthropic',harnessId:'claude-code'");
}
const fixtureSourcePath=path.join(output,'fixture-source.tsx');
await fs.writeFile(fixtureSourcePath,fixture);
const hash=createHash('sha256').update(baseline).update(fixture).update(await fs.readFile(fileURLToPath(import.meta.url))).update(JSON.stringify(extra));
if(lot==='preview') {
  const documentSource=sourceRef?git(sourceRef,'tools/design-review/preview-document.html'):await fs.readFile(path.join(repo,'tools/design-review/preview-document.html'),'utf8');
  hash.update(documentSource);
  await fs.writeFile(path.join(output,'preview-document.html'),documentSource);
}
for(const file of changed.sort())hash.update(file).update(sourceRef?git(sourceRef,file):await fs.readFile(path.join(repo,file)));
let xtermCss='';
if(lot==='workspace-tools'){xtermCss=await fs.readFile(path.join(repo,'node_modules/@xterm/xterm/css/xterm.css'),'utf8');hash.update(xtermCss);await fs.writeFile(path.join(output,'xterm.css'),xtermCss);}
const generatedId=hash.digest('hex').slice(0,16);
let approval=null;
try {approval=JSON.parse(await fs.readFile(path.join(rootOutput,lot+'-approval.json'),'utf8'));} catch(error){if(error.code!=='ENOENT')throw error;}
const candidateId=sourceRef&&approval?approval.approvedCandidateId:lotSources[lot].renderedCandidateId??generatedId;
const fixtureModule={[fixturePath.replace(/\.tsx$/,'')]:compile(fixturePath,fixture)};
for(const before of [true,false]) {
  const modules={...common,...extra,...(before?beforeModules:afterModules),...fixtureModule};
  if(lot==='notices') {
    const file='app/_components/SonnerToastHost.tsx';
    const source=before?git(baseline,file):sourceRef?git(sourceRef,file):await fs.readFile(path.join(repo,file),'utf8');
    if(!source.includes('duration: 4500,'))throw Error('Durata toast-ului nu poate fi controlată pentru review.');
    modules[file.replace(/\.tsx$/,'')]=compile(file,source.replace('duration: 4500,','duration: 900000,'));
  }
  const runExport={panels:'runFixture',settings:'runSettingsFixture',response:'runResponseFixture',menus:'runMenusFixture',controls:'runControlsFixture',dialogs:'runDialogsFixture',feedback:'runFeedbackFixture',notices:'runNoticesFixture',activity:'runActivityFixture',plan:'runPlanFixture',attachments:'runAttachmentsFixture',recovery:'runRecoveryFixture',files:'runFilesFixture',preview:'runPreviewFixture',navigation:'runNavigationFixture','ai-settings':'runAiSettingsFixture','secondary-settings':'runSecondarySettingsFixture','git-review':'runGitReviewFixture','workspace-tools':'runWorkspaceToolsFixture',auxiliary:'runAuxiliaryFixture'}[lot];
  const entry=runExport?`import {${runExport}} from './${fixturePath.replace(/\.tsx$/,'')}';${runExport}();`:`import './${fixturePath.replace(/\.tsx$/,'')}';`;
  const jsonPolicy=await fs.readFile(path.join(repo,'desktop/model-admission/policy.json'),'utf8');
  const jsonRecord=await fs.readFile(path.join(repo,'desktop/model-admission/records/codevalanche-local-qwen3-8-27b.20260817.json'),'utf8');
  const bundle=await buildCodevalancheChromiumBundle({entry,stubsByModule:modules,stubsBySpec:{'../../desktop/model-admission/policy.json':`module.exports=${JSON.stringify(JSON.parse(jsonPolicy))};`,'../../desktop/model-admission/records/codevalanche-local-qwen3-8-27b.20260817.json':`module.exports=${JSON.stringify(JSON.parse(jsonRecord))};`,'@xterm/xterm/css/xterm.css':'module.exports={};','next/link':'module.exports=props=>require("react").createElement("a",{...props,onClick:event=>{props.onClick?.(event);event.preventDefault()}},props.children);','next/navigation':'const query=new URLSearchParams();exports.useRouter=()=>({push:()=>{},replace:()=>{},refresh:()=>{}});exports.usePathname=()=>"/studio";exports.useSearchParams=()=>query;','next/dynamic':'module.exports=(loader,options)=>{const React=require("react");const Leaf=React.lazy(loader);return props=>React.createElement(React.Suspense,{fallback:null},React.createElement(Leaf,props));};'}});
  const cssPath=path.join(repo,'app/globals.css');
  let cssSource=before?git(baseline,'app/globals.css'):sourceRef?git(sourceRef,'app/globals.css'):await fs.readFile(cssPath,'utf8');
  const motionSource=before?git(baseline,'app/motion.css'):sourceRef?git(sourceRef,'app/motion.css'):await fs.readFile(path.join(repo,'app/motion.css'),'utf8');
  cssSource=cssSource.replace('@import "./motion.css";',motionSource);
  // Tailwind discovers classes from the working checkout. Before must also
  // discover classes removed by the candidate, such as the old close position.
  if(before)cssSource+=`\n@source ${JSON.stringify(beforeSourceDirectory.replaceAll('\\','/'))};\n`;
  cssSource+=`\n@source ${JSON.stringify(fixtureSourcePath.replaceAll('\\','/'))};\n`;
  const css=(await postcss([tailwind({optimize:false})]).process(cssSource,{from:cssPath})).css;
  // The review's Reduced toggle must reproduce the application's real media
  // rules, including spatial guards and static skeletons, not just durations.
  const reducedPreview=postcss.root();
  postcss.parse(css).walkAtRules('media',media=>{
    if(media.params.replaceAll(/\s/g,'')!=='(prefers-reduced-motion:reduce)')return;
    media.walkRules(rule=>{
      const clone=rule.clone();clone.selectors=rule.selectors.map(selector=>
        /^(?:html|:root)$/.test(selector)?'html[data-review-reduce="true"]':
        selector.startsWith(':root')?selector.replace(':root','html[data-review-reduce="true"]'):
        'html[data-review-reduce="true"] '+selector);
      reducedPreview.append(clone);
    });
  });
  const prelude=`window.REVIEW_VERSION=${JSON.stringify(before?'before':'after')};window.REVIEW_CANDIDATE_ID=${JSON.stringify(candidateId)};window.REVIEW_XTERM_CSS=${JSON.stringify(xtermCss).replaceAll('<','\\u003c')};window.__fixtureRequests=[];window.fetch=async url=>{window.__fixtureRequests.push(String(url));return new Response(JSON.stringify({ok:false,error:'review_fixture_unavailable'}),{status:503,headers:{'content-type':'application/json'}})};if(navigator.mediaDevices)navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Microfonul este dezactivat în acest fixture.','NotAllowedError')};`;
  const html=`<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codevalanche ${lot} · ${before?'Before':'After'}</title><style>${css}\n${reducedPreview.toString()}\n${sceneCss}</style></head><body><div id="root"></div><script>${prelude}</script><script>${bundle.replaceAll('</script','<\\/script')}</script></body></html>`;
  await fs.writeFile(path.join(output,before?'before.html':'after.html'),html);
  console.log(`${lot}/${before?'before':'after'}: ${Math.round(html.length/1024)} KiB`);
}
const panel=lot==='panels';
const settings=lot==='settings';
const response=lot==='response';
const fixtures=response?[['prose','Proză și liste'],['code','Cod'],['long_code','Cod lung · Copy la scroll'],['table','Tabele'],['streaming','Streaming'],['long','Răspuns lung'],['empty','Fără text']]:settings?[['general','General'],['browser','Browser'],['loading','Încărcare'],['error','Eroare'],['disabled','Dezactivat']]:panel?[['open','Panouri deschise'],['sidebar_closed','Sidebar restrâns'],['side_closed','Panou lateral închis'],['bottom_open','Panou inferior deschis'],['expanded','Panou lateral extins'],['loading','Încărcare']]:['empty','draft','multiline','attachments','running','error','disabled'].map((id,i)=>[id,['Gol','Draft','Multiline','Atașamente','Agent în lucru','Eroare','Dezactivat'][i]]);
const manifest={lot,lotLabel:panel?'Lot 02 · Sidebar și panouri':'Lot 01 · Composer',baseline:{sha:baseline,label:panel?'Before · composer aprobat':'Before · fixurile motion aprobate'},candidate:{id:candidateId,label:panel?'Lot 02 · Sidebar și panouri':'Lot 01 · Composer',sourceHash:candidateId,branch:'codex/ui-design-review-20261002',files:changed,sourceSnapshot:sourceRef},frames:{before:`/before.html?lot=${lot}`,after:`/after.html?lot=${lot}`},captures:{before:`/before-composer.png?lot=${lot}`,after:`/after-composer.png?lot=${lot}`},captureLabel:panel?'Suprapunere · Panouri deschise, light, 1200 px':'Suprapunere · Draft, light, 640 px',defaultViewport:panel?1200:640,defaultScenario:panel?'open':'draft',scope:panel?[{title:'Acțiuni de panou',before:'Zone compacte de 28 px',after:'Acțiuni coerente de 32 px și gap de 8 px'},{title:'Antete',before:'Panoul inferior are alt ritm',after:'Antete comune de 40 px, aliniere optică'},{title:'Sidebar',before:'Feedback și spațiere locale',after:'Ritm comun pentru acțiuni, aceleași date'}]:[{title:'Lizibilitate',before:'Text compact, nivel label',after:'Corp de 14 px și spațiu de citire mai calm'},{title:'Geometrie',before:'Padding dens și gap compact',after:'Ritm coerent între editor și controale'}],fixtures:fixtures.map(([id,label])=>({id,label})),capabilities:{realComposer:!panel,realSidebar:panel,realPanels:panel,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'},approval:lot==='composer'?approval:null,createdAt:new Date().toISOString()};
if(settings)Object.assign(manifest,{lotLabel:'Lot 03 · Settings',candidate:{...manifest.candidate,label:'Lot 03 · Settings'},defaultViewport:900,defaultScenario:'general',captureLabel:'Suprapunere · General, light, 900 px',scope:[{title:'Ierarhie',before:'Etichete compacte, explicații apropiate',after:'Etichete 14 px și explicații 12 px, ritm clar'},{title:'Rânduri',before:'Ritm local între grupuri',after:'Spațiu comun de 16 px și aliniere coerentă'},{title:'Controale',before:'Primitivele existente',after:'Aceleași controale, valori și contrast'}],capabilities:{realSettingsSections:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'}});
if(response)Object.assign(manifest,{lotLabel:'Lot 04 · Răspuns compact',candidate:{...manifest.candidate,label:'Lot 04 · Răspuns compact · v2'},defaultViewport:900,defaultScenario:'prose',captureLabel:'Suprapunere · Densitatea Before păstrată, light, 900 px',scope:[{title:'Densitate',before:'Text, lățime și spațiere compacte',after:'Aceleași dimensiuni și același ritm ca Before'},{title:'Feedback Copy',before:'Eticheta își poate schimba lățimea',after:'Copiază/Copiat păstrează aceeași geometrie'},{title:'Cod lung',before:'Copy se pierde deasupra zonei vizibile',after:'Copy rămâne în raza blocului, la scroll'}],capabilities:{realMarkdownRenderer:true,realHighlighting:true,native:false,backend:false,fixtureControlled:true,streaming:'Snapshot-uri primite manual; fără coadă de reveal',clipboard:'Captură locală pentru review',fonts:'Aceeași stivă nativă de fonturi ca produsul'}});
if(lot==='menus')Object.assign(manifest,{
  lotLabel:'Lot 05 · Meniuri compacte',candidate:{...manifest.candidate,label:'Lot 05 · Meniuri compacte'},
  baseline:{sha:baseline,label:'Before · primitivele existente după loturile 01–04'},
  defaultViewport:640,defaultScenario:'dropdown',captureLabel:'Suprapunere · Meniu deschis, light, 640 px',
  fixtures:[['dropdown','Meniu de acțiuni'],['submenu','Submeniu'],['select','Select'],['context','Meniu contextual'],['tooltip','Tooltip'],['disabled','Dezactivat'],['rtl','RTL']].map(([id,label])=>({id,label})),
  scope:[{title:'Focus și iconițe',before:'Fundal neutru, iconițe rămase estompate',after:'Accent discret pe rândul activ, contur la tastatură și iconițe lizibile'},{title:'Geometrie',before:'Rânduri de 36 px și text de 14 px',after:'Aceleași dimensiuni; shortcut-uri cu tracking normal'},{title:'Suprafețe',before:'Umbra comună într-un singur strat',after:'Două straturi discrete, aceeași rază de 12 px'},{title:'Comportament',before:'Radix și motion comune',after:'Aceleași primitive și tranziții; tooltip-ul existent păstrat'}],
  capabilities:{realSharedMenus:true,realSelect:true,realTooltip:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul',handlers:'Acțiuni locale de fixture, fără efecte externe'},
});
if(lot==='controls')Object.assign(manifest,{
  lotLabel:'Lot 06 · Căutare și segmente',candidate:{...manifest.candidate,label:'Lot 06 · v2 · Selecție albă în light'},
  baseline:{sha:baseline,label:'Before · loturile 01–05 aprobate'},defaultViewport:640,defaultScenario:'overview',
  captureLabel:'Suprapunere · Controale comune, light, 640 px',
  fixtures:[['overview','Controale comune'],['search','Căutare completată'],['segments','Segmente'],['error','Eroare'],['disabled','Dezactivat'],['readonly','Doar citire'],['rtl','RTL']].map(([id,label])=>({id,label})),
  scope:[{title:'Căutare',before:'Lupa rămâne neutră la focus și eroare',after:'Microfeedback al lupei la focus/eroare; aspectul în repaus este păstrat'},{title:'Segmente',before:'Selecție albă în light, neutră în dark',after:'Albul păstrat în light; contur interior și iconiță activă. Dark păstrează finisarea evaluată'},{title:'Consistență',before:'Primitive comune și adaptoare existente',after:'Feedbackul comun se transmite și adaptoarelor existente'},{title:'Geometrie și input',before:'Dimensiunile și handlers native',after:'Aceleași dimensiuni; tastare, clear și selecție imediate'}],
  capabilities:{realSearchField:true,realSegmentedControl:true,realCompatibilityAdapters:true,realChangedFilesTree:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='dialogs')Object.assign(manifest,{
  lotLabel:'Lot 07 · Dialoguri și confirmări',candidate:{...manifest.candidate,label:'Lot 07 · Dialoguri compacte'},
  baseline:{sha:baseline,label:'Before · loturile 01–06 aprobate'},defaultViewport:640,defaultScenario:'rename',
  captureLabel:'Suprapunere · Redenumire reală, light, 640 px',
  fixtures:[['rename','Redenumire'],['archive','Arhivare'],['delete','Ștergere'],['pending','În curs'],['error','Eroare'],['light_dismiss','Închidere la exterior'],['long','Conținut lung'],['custom_surface','Suprafață particularizată'],['rtl','RTL']].map(([id,label])=>({id,label})),
  scope:[{title:'Suprafață',before:'Dialog/Alert repetă aceleași clase; fundalul paginii',after:'O definiție comună; fundal de suprafață, bordură și umbră coerente'},{title:'Închidere',before:'Iconiță și zonă de apăsare de 16 px',after:'Zonă de 32 px prin Button comun; aceeași iconiță de 16 px și aceeași poziție'},{title:'Geometrie',before:'Lățime, padding, fonturi și centrare native',after:'Aceleași dimensiuni ale dialogului și conținutului'},{title:'Motion și comportament',before:'Tranziții comune și comportament Radix',after:'Tranzițiile existente verificate; focus, Escape, pending și click exterior păstrate'}],
  capabilities:{realConversationDialogs:true,realConfirmDialog:true,realSharedDialog:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='feedback')Object.assign(manifest,{
  lotLabel:'Lot 08 · Acțiuni și încărcare',candidate:{...manifest.candidate,label:'Lot 08 · v2 · Etichetă centrată'},
  baseline:{sha:baseline,label:'Before · loturile 01–07 aprobate'},defaultViewport:640,defaultScenario:'overview',
  captureLabel:'Suprapunere · Butoane și switch-uri, light, 640 px',
  fixtures:[['overview','Controale comune'],['buttons','Butoane'],['switches','Switch-uri'],['loading','Încărcare'],['pending','Confirmare în curs'],['disabled','Dezactivat'],['error','Eroare'],['rtl','RTL']].map(([id,label])=>({id,label})),
  scope:[{title:'Switch',before:'Culori și deplasare native',after:'Halo discret la hover și răspuns tactil al discului la apăsare; aceeași geometrie și culori'},{title:'Confirmare ocupată',before:'Textul pending și spinnerul pot muta lățimea butonului',after:'Spinner de 12 px în paddingul existent, numai în pending; textul rămâne centrat și lățimea stabilă'},{title:'Stare normală',before:'Dimensiuni native ale butonului',after:'Aceleași dimensiuni, fără slot gol; etichetă centrată'},{title:'Butoane și skeleton',before:'Primitive comune existente',after:'Aspectul de bază și shimmer-ul păstrate/verificate; ConfirmDialog folosește Spinner comun'}],
  capabilities:{realButtons:true,realSwitches:true,realConfirmDialog:true,realSpinner:true,realSkeleton:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='notices')Object.assign(manifest,{
  lotLabel:'Lot 09 · Indicii și notificări',candidate:{...manifest.candidate,label:'Lot 09 · Indicii și notificări'},
  baseline:{sha:baseline,label:'Before · include corecția lotului 08 evaluat'},defaultViewport:900,defaultScenario:'icons',
  captureLabel:'Suprapunere · Chrome real, light, 900 px',
  fixtures:[['icons','Indiciile iconițelor'],['tooltip_long','Indiciu lung'],['success','Succes'],['error','Eroare'],['action','Notificare cu acțiune'],['long_notice','Notificare lungă'],['announcement','Anunț accesibil'],['rtl','RTL']].map(([id,label])=>({id,label})),
  scope:[{title:'Iconițe de panou',before:'Indiciu title desenat de browser',after:'SimpleTooltip comun pentru cele trei acțiuni; geometrie și handlers păstrate'},{title:'Indiciu lung',before:'Un șir neîntrerupt poate depăși bula',after:'Încadrare în viewport și împărțire sigură a șirurilor lungi'},{title:'Notificări',before:'Iconițe cu aceeași culoare informativă',after:'Succes/eroare cu culori semantice; colțuri și umbră comune, aceeași dimensiune a textului'},{title:'Acțiune și poziționare',before:'Acțiune locală și coloană protejată',after:'Focus vizibil; aceeași autoritate toast și aceleași limite de coloană'}],
  capabilities:{realPanelChrome:true,realTooltip:true,realSonnerToastHost:true,native:false,backend:false,fixtureControlled:true,toastExpiry:'Prelungită numai în preview pentru evaluare; produsul păstrează 4500ms',fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='activity')Object.assign(manifest,{
  lotLabel:'Lot 10 · Activitatea agentului',candidate:{...manifest.candidate,label:'Lot 10 · Activitate compactă'},
  baseline:{sha:baseline,label:'Before · lotul 09 aprobat, corecția 08 păstrată'},defaultViewport:640,defaultScenario:'settled',
  captureLabel:'Suprapunere · Blocaj vizibil, light, 640 px',
  fixtures:[['settled','Activitate încheiată'],['expanded','Grup expandabil'],['warning','Avertisment'],['blocked','Blocaj'],['updates','Actualizare primită'],['empty','Fără activitate'],['many','Istoric mai lung'],['rtl','RTL']].map(([id,label])=>({id,label})),
  scope:[{title:'Statusuri reale',before:'Iconițe neutre pentru fiecare intrare',after:'Aceleași tonuri semantice ca badge-ul de status; avertismentul are iconiță de alertă'},{title:'Expandare',before:'Chevron cu timing local și aliniere fizică',after:'Timing comun, hover coerent și aliniere RTL; conținutul apare o dată la expandare'},{title:'Valori actualizate',before:'Numărătorile reflectă raportul primit',after:'Aceleași valori imediat, cu un settle discret când se schimbă'},{title:'Reguli păstrate',before:'Grupare, buget și afișare obligatorie a erorilor',after:'Aceleași reguli, chei și dimensiuni; fără rescriere de controller sau interpolare a înălțimii'}],
  capabilities:{realAgentActivityLedger:true,realGroupingAndDisclosure:true,realListWindow:true,native:false,backend:false,fixtureControlled:true,preferences:'Context fix de locale/format oră pentru review',fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='plan')Object.assign(manifest,{
  lotLabel:'Lot 11 · Planul agentului',candidate:{...manifest.candidate,label:'Lot 11 · Plan compact'},
  baseline:{sha:baseline,label:'Before · lotul 10 aprobat'},defaultViewport:640,defaultScenario:'running',
  captureLabel:'Suprapunere · Plan real expandat, light, 640 px',
  fixtures:[['running','În rulare'],['completed','Încheiat'],['warning','Încheiat cu avertismente'],['failed','Eșec'],['stopped','Oprit'],['updates','Valori primite'],['long','Plan lung'],['hidden','Fără plan declarat'],['rtl','RTL'],['dual','Două planuri']].map(([id,label])=>({id,label})),
  scope:[{title:'Expandare',before:'Indicator compact, fără săgeată',after:'Săgeată în paddingul existent și intrare comună a listei; aceeași dimensiune'},{title:'Tastatură',before:'Click/Enter și listă statică',after:'Lista poate primi focus și derula; Escape închide și revine la indicator'},{title:'Identitate',before:'Același id DOM pentru fiecare plan',after:'Fiecare instanță are aria-controls către propria listă'},{title:'Progres adevărat',before:'Pași declarați, valori din raportul real',after:'Aceeași derivare; valorile se afișează imediat și au settle discret, fără pași inventați'}],
  capabilities:{realRunPlanHud:true,realViewModel:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='attachments')Object.assign(manifest,{
  lotLabel:'Lot 12 · Atașamente și referințe',candidate:{...manifest.candidate,label:'Lot 12 · Cipuri compacte'},
  baseline:{sha:baseline,label:'Before · lotul 10 aprobat'},defaultViewport:640,defaultScenario:'ready',
  captureLabel:'Suprapunere · Aceleași atașamente, light, 640 px',
  fixtures:[['ready','Pregătite'],['uploading','Încărcare'],['error','Eroare'],['long','Nume lungi'],['disabled','Agent în curs'],['references','Referințe'],['stale','Referință modificată'],['rtl','RTL'],['empty','Fără atașamente']].map(([id,label])=>({id,label})),
  scope:[{title:'Preview și eliminare',before:'Enter/Space pe X pot ajunge la preview-ul cipului',after:'Acțiuni independente; tastatura elimină numai fișierul ales'},{title:'Acțiune vizibilă',before:'X apare la hover sau la focus direct',after:'X apare și la focus în cip și pe dispozitive cu pointer grosier; aceeași poziție suprapusă'},{title:'RTL',before:'Spațiere și X aliniate fizic',after:'Aliniere logică pentru iconiță, spinner și X'},{title:'Densitate',before:'Cipuri compacte, fără slot rezervat',after:'Aceeași structură și aceeași selecție în text; fără spațiu gol nou'}],
  capabilities:{realPendingAttachments:true,realReferenceChips:true,realInlineChip:true,native:false,backend:false,fixtureControlled:true,preview:'Captură locală a callback-ului, fără deschiderea de fișiere',fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='recovery')Object.assign(manifest,{
  lotLabel:'Lot 13 · Pornire și revenire',candidate:{...manifest.candidate,label:'Lot 13 · Stări reale și acțiuni'},
  baseline:{sha:baseline,label:'Before · lotul 10 aprobat'},defaultViewport:640,defaultScenario:'start',
  captureLabel:'Suprapunere · Start real, light, 640 px',
  fixtures:[['start','Pornire'],['no-agent','Fără agent'],['missing-project','Proiect absent'],['missing-conversation','Conversație absentă'],['error','Eroare'],['opening','Deschidere în curs'],['starting','Sarcină în curs'],['model','Conectare model'],['rtl','RTL'],['long','Conținut lung']].map(([id,label])=>({id,label})),
  scope:[{title:'Acțiuni de pornire',before:'Butoane locale și focus neuniform',after:'Button comun cu geometria păstrată; feedback și focus consecvente'},{title:'GitHub',before:'Deschidere fără relație accesibilă și fără Escape',after:'Relație unică către formular; intrare discretă, Escape și focus înapoi'},{title:'Setup model',before:'Linkuri cu hover instantaneu',after:'Aceleași destinații și dimensiuni, cu timing comun și focusul existent'},{title:'Reguli păstrate',before:'Prompt brut, stare in-use, conectare și erori reale',after:'Aceleași reguli; callback-uri capturate local, fără IO în preview'}],
  capabilities:{realMissingWorkspace:true,realModelSetupRoutes:true,native:false,backend:false,fixtureControlled:true,handlers:'Captură locală pentru folder, conectare, start și import; fără efecte externe',fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='files')Object.assign(manifest,{
  lotLabel:'Lot 14 · Arbore și rânduri de fișiere',candidate:{...manifest.candidate,label:'Lot 14 · Fișiere compacte'},
  baseline:{sha:baseline,label:'Before · loturile 11–13 aprobate'},defaultViewport:640,defaultScenario:'overview',
  captureLabel:'Suprapunere · Arbore real, light, 640 px',
  fixtures:[['overview','Arbore'],['collapsed','Restrângere'],['search','Filtrare'],['long','Căi lungi'],['empty','Fără fișiere'],['updates','Cale primită'],['rtl','RTL'],['dual','Două instanțe'],['hidden','Ascundere fără remontare']].map(([id,label])=>({id,label})),
  scope:[{title:'Iconițe',before:'Arbore generic; cardul are deja iconițe pe tipuri',after:'Același renderer real în arbore și card; glyph-urile existente păstrate'},{title:'Disclosure',before:'Timing local și etichetă Expand posibil incorectă sub filtrare',after:'Chevron cu timing comun, relație aria unică și numele stării vizibile'},{title:'Rânduri',before:'Butoane locale și indentare fizică',after:'Button comun cu focus inset, aceeași geometrie și indentare logică RTL'},{title:'Date și stare',before:'Click în timpul filtrării poate modifica invizibil preferința de collapse',after:'Filtrarea expune rezultatele fără schimbarea preferinței; query, chei și căi păstrate'}],
  capabilities:{realChangedFilesTree:true,realTreeModel:true,realSharedFileRowIcon:true,native:false,backend:false,fixtureControlled:true,selection:'Callback local pentru calea exactă, fără deschiderea editorului',fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});
if(lot==='preview')Object.assign(manifest,{
  lotLabel:'Lot 15 · Previzualizare atașamente',candidate:{...manifest.candidate,label:'Lot 15 · Preview și zoom'},
  baseline:{sha:baseline,label:'Before · lotul 14 aprobat'},defaultViewport:640,defaultScenario:'image',captureLabel:'Suprapunere · Imagine reală în preview, light, 640 px',
  fixtures:[['image','Imagine'],['minimum','Zoom minim'],['maximum','Zoom maxim'],['text','Document text'],['pdf','PDF indisponibil'],['document','Document în iframe'],['long','Text lung'],['rtl','RTL'],['reopen','Închidere și redeschidere']].map(([id,label])=>({id,label})),
  scope:[{title:'Acțiuni antet',before:'Download anchor și Close Button, iconițe de dimensiuni diferite',after:'Button comun pentru ambele, iconițe20px și aliniere logică; zonele44px păstrate'},{title:'Zoom imagine',before:'Timing local150ms, procent static',after:'Timing comun160ms, procent live cu geometrie stabilă și reduced motion'},{title:'Documente',before:'Controale zoom vizibile fără implementare de zoom pentru document',after:'Comenzi aplicabile tipului de conținut; zoom și taste +/- doar pentru imagine'},{title:'Comportament',before:'Focus trap, Escape, limite și scroll existente',after:'Aceleași granițe/focus; închidere și reopen100% verificate, fără lifecycle nou'}],
  capabilities:{realAttachmentPreviewDialog:true,realPreviewStateAndLifecycle:true,native:false,backend:false,fixtureControlled:true,downloads:'Capturate local; nu se descarcă fișiere',document:'HTML local de exemplu în iframe sandbox; fără conversie DOCX sau API',fonts:'Aceeași stivă nativă de fonturi ca produsul'},
});

if(lot==='navigation')Object.assign(manifest,{lotLabel:'Lot 16 · Command Palette și navigație',candidate:{...manifest.candidate,label:'Lot 16 · Navigație compactă'},baseline:{sha:baseline,label:'Before · lotul 14 aprobat'},defaultViewport:640,defaultScenario:'overview',captureLabel:'Suprapunere · Palette reală, light, 640 px',fixtures:[['overview','Comenzi'],['search','Căutare'],['empty','Fără rezultate'],['long','Selecție la capăt'],['appearance','Aspect'],['rtl','RTL'],['reopen','Redeschidere']].map(([id,label])=>({id,label})),scope:[{title:'Navigație tastatură',before:'Opțiunea selectată poate rămâne în afara listei',after:'End/Arrow o aduc în vedere; se derulează numai lista, inputul păstrează focusul'},{title:'Finisare',before:'Rânduri și iconițe cu feedback local',after:'Timing comun, iconiță selectată lizibilă și aliniere logică; aceeași geometrie'},{title:'Scope',before:'Sidebar și modele existente',after:'Sidebar inspectat; rutele, shortcut-urile și dispatch-ul păstrate'}],capabilities:{realCommandPalette:true,realModelAndThemes:true,native:false,backend:false,fixtureControlled:true,preferences:'Mutatori reali cu stocare izolată local',fonts:'Aceeași stivă nativă de fonturi ca produsul'}});
if(lot==='ai-settings')Object.assign(manifest,{lotLabel:'Lot 17 · Settings AI',candidate:{...manifest.candidate,label:'Lot 17 · Providere și Local AI'},baseline:{sha:baseline,label:'Before · lotul 14 aprobat'},defaultViewport:640,defaultScenario:'overview',captureLabel:'Suprapunere · Rânduri AI reale, light, 640 px',fixtures:[['overview','Privire generală'],['providers','Providere'],['local','Local AI'],['loading','Încărcare'],['error','Eroare'],['disabled','Dezactivat'],['progress','Progres primit'],['indeterminate','Progres nedeterminat'],['long','Conținut lung'],['rtl','RTL'],['dual','Două logo-uri']].map(([id,label])=>({id,label})),scope:[{title:'Acțiuni provider',before:'Ramuri cu butoane locale',after:'Button comun; aceleași dimensiuni și handlers'},{title:'Local AI',before:'Title nativ și progres cu timing local500ms',after:'Tooltip comun și progres din snapshot cu timing comun160ms'},{title:'Logo și RTL',before:'ID de gradient Qwen repetat și margini fizice',after:'ID unic per instanță și spacing logic; glyph-ul păstrat'},{title:'Reguli',before:'Capabilități, statusuri și modele reale',after:'Aceleași reguli; acțiuni native/secret/clipboard capturate local'}],capabilities:{realProviderRows:true,realLocalAiRows:true,realCatalog:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'}});
if(lot==='secondary-settings')Object.assign(manifest,{lotLabel:'Lot 18 · Pluginuri și arhivare',candidate:{...manifest.candidate,label:'Lot 18 · Settings secundare'},baseline:{sha:baseline,label:'Before · lotul 14 aprobat'},defaultViewport:640,defaultScenario:'plugins',captureLabel:'Suprapunere · Pluginuri reale, light, 640 px',fixtures:[['plugins','Pluginuri'],['mcps','MCP'],['disabled','Dezactivat'],['error','Eroare'],['loading','Încărcare'],['archive','Arhivare'],['customdays','Zile particularizate'],['confirmation','Confirmare'],['partial','Plan incomplet'],['rtl','RTL arhivare'],['icons','Iconițe'],['plugins-rtl','RTL pluginuri']].map(([id,label])=>({id,label})),scope:[{title:'Pluginuri',before:'Focus local și X fără tooltip',after:'Focus comun, drawer cu intrare și tooltip; aceleași dimensiuni'},{title:'Arhivare',before:'Disclosure și feedback de validare locale',after:'Chevron comun, relații unice pentru eroare și focus coerent'},{title:'Iconițe',before:'Unele capability tiles ignoră className; gradient Lovable repetat',after:'Stilul primit este respectat și gradientul este unic'},{title:'Contracte',before:'Auth, transport și sweep fences',after:'Aceleași contracte; simulare locală declarată, fără operații externe'}],capabilities:{realPluginsSection:true,realArchiveSections:true,realCatalogAndSweepModels:true,native:false,backend:false,fixtureControlled:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'}});

if(lot==='git-review')Object.assign(manifest,{lotLabel:'Lot 19 · Git și diff review',candidate:{...manifest.candidate,label:'Lot 19 · Review compact'},baseline:{sha:baseline,label:'Before · lotul 14 aprobat'},defaultViewport:640,defaultScenario:'overview',captureLabel:'Suprapunere · Git real, light,640px',fixtures:[['overview','Git'],['diff','Diff'],['hunks','Hunk-uri'],['branches','Branch-uri'],['blocked','Blocaj'],['clean','Curat'],['unavailable','Git indisponibil'],['long','Conținut lung'],['rtl','RTL'],['activity','Activitate Git'],['activity-empty','Fără branch-uri'],['activity-default','Branch principal']].map(([id,label])=>({id,label})),scope:[{title:'Acțiuni Git',before:'Butoane locale',after:'Button comun, padding și tipografie păstrate'},{title:'Review',before:'Chevron cu timing local, focus neuniform',after:'Motion și focus comune; deciziile/windowing/copy rămân aceleași'},{title:'Contracte',before:'Snapshot și tokens/path pentru operații',after:'Aceleași fences; mutațiile din fixture sunt refuzate, fără succes fals'}],capabilities:{realGitPanel:true,realChangedFilesCard:true,realBranchPicker:true,native:false,backend:false,fixtureControlled:true,operations:'GET local; mutații refuzate explicit',fonts:'Aceeași stivă nativă de fonturi ca produsul'}});
if(lot==='workspace-tools')Object.assign(manifest,{lotLabel:'Lot 20 · Editor, terminal și controale desktop',candidate:{...manifest.candidate,label:'Lot 20 · Workspace tools'},baseline:{sha:baseline,label:'Before · lotul 14 aprobat'},defaultViewport:900,defaultScenario:'terminal',captureLabel:'Suprapunere · Xterm real, light,900px',fixtures:[['terminal','Terminal'],['editor','Editor'],['markdown','Markdown'],['runner','Comenzi'],['captions','Controale fereastră'],['empty','Gol'],['loading','Încărcare'],['error','Eroare'],['disabled','Dezactivat'],['long','Conținut lung'],['rtl','RTL'],['permission','Permisiuni native'],['discovering','Descoperire permisiuni'],['permission-error','Eroare permisiuni'],['permission-unselected','Alegere explicită'],['permission-rtl','Permisiuni RTL'],['permission-dual','Două controale'],['model-picker','Listă modele'],['model-long','Modele lungi'],['model-rtl','Modele RTL']].map(([id,label])=>({id,label})),scope:[{title:'Chrome',before:'Acțiuni și captions cu renderere locale',after:'Button și Tooltip comune; geometrii/glyph-uri păstrate'},{title:'Conținut',before:'Xterm/FitAddon și CodeWorkspace existente',after:'Motoare reale cu transport local capturat; fără schimbarea controller-elor'},{title:'Native',before:'Invocări desktop/PTY',after:'Captură locală; verificarea nativă rămâne separată'}],capabilities:{realXterm:true,realFitAddon:true,realCodeWorkspace:true,native:false,backend:false,fixtureControlled:true,transport:'Controller de sesiune și operații host capturate, autoOpen=false',xtermCss:'CSS real inclus în fingerprint',realNativePermissionPicker:true,realModelPicker:true,fonts:'Aceeași stivă nativă de fonturi ca produsul'}});
if(lot==='auxiliary')Object.assign(manifest,{lotLabel:'Lot 21 · Onboarding și automatizări',candidate:{...manifest.candidate,label:'Lot 21 · Suprafețe auxiliare'},baseline:{sha:baseline,label:'Before · lotul 14 aprobat'},defaultViewport:640,defaultScenario:'onboarding',captureLabel:'Suprapunere · Onboarding real, light,640px',fixtures:[['onboarding','Onboarding'],['models','Modele'],['onboarding-error','Eroare onboarding'],['checks','Verificări'],['checking','În verificare'],['form','Formular'],['saving','Salvare'],['empty','Gol'],['runs','Rulări'],['dialog','Dialog'],['automation-error','Eroare automatizare'],['loading','Încărcare'],['disabled','Dezactivat'],['long','Conținut lung'],['rtl','RTL automatizări'],['onboarding-rtl','RTL onboarding'],['dual','Două formulare']].map(([id,label])=>({id,label})),scope:[{title:'Onboarding',before:'Corpul scrollabil nu are stop de tastatură explicit',after:'Focus și PageDown fără mișcarea footerului; figură/geometrie păstrate'},{title:'Status',before:'Spinner local și ID comun între formulare',after:'Spinner comun și ID unic pentru status/eroare'},{title:'Acțiuni',before:'Butoane text și busy Save care poate crește',after:'Button comun și Save stabil, spinner numai în paddingul existent'},{title:'Reguli',before:'Scheduler, permisiuni și persistență',after:'Aceleași reguli; dovezi/acțiuni native capturate/refuzate local'}],capabilities:{realOnboardingOverlay:true,realAutomationFormAndList:true,native:false,backend:false,fixtureControlled:true,operations:'Store și transport local, native actions refuzate',fonts:'Aceeași stivă nativă de fonturi ca produsul'}});
await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2));
if(lot==='composer'&&approval) {
  const previous=JSON.parse(await fs.readFile(path.join(rootOutput,'review-state.json'),'utf8'));
  if(previous.candidateId===approval.approvedCandidateId)await fs.writeFile(path.join(output,'review-state.json'),JSON.stringify(previous,null,2));
}
console.log(`Candidate ${candidateId}; output ${output}`);
