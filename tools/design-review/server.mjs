import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {applyReviewAction,reconcileReviewState} from './review-store.mjs';

if(process.argv.includes('--catalog')) {
  const {serveCatalog,catalogFrameOriginsFromArgs}=await import('./catalog-server.mjs');
  const out=process.argv.indexOf('--output'),portAt=process.argv.indexOf('--port');
  const frameOrigins=catalogFrameOriginsFromArgs(process.argv.slice(2));
  const {server,...info}=await serveCatalog({...(out<0?{}:{output:path.resolve(process.argv[out+1])}),port:portAt<0?0:Number(process.argv[portAt+1]),frameOrigins});
  console.log(JSON.stringify(info));
  process.on('SIGINT',()=>server.close(()=>process.exit()));
  process.on('SIGTERM',()=>server.close(()=>process.exit()));
  await new Promise(()=>{});
}

const tool=path.dirname(fileURLToPath(import.meta.url));
const repo=path.resolve(tool,'../..');
const output=path.resolve(repo,'../../_audit/ui-design-review-20261002');
let queue=Promise.resolve();
let port;
const respond=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
function lotPath(lot){if(!['composer','panels','settings','response','menus','controls','dialogs','feedback','notices','activity','plan','attachments','recovery','files','preview','navigation','ai-settings','secondary-settings','git-review','workspace-tools','auxiliary'].includes(lot))throw Error('Lot necunoscut.');return path.join(output,lot);}
async function availableLots(){
  const entries=[];
  for(const [id,label]of [['composer','Lot 01 · Composer'],['panels','Lot 02 · Sidebar și panouri'],['settings','Lot 03 · Settings'],['response','Lot 04 · Răspunsul agentului'],['menus','Lot 05 · Meniuri și popup-uri'],['controls','Lot 06 · Căutare și segmente'],['dialogs','Lot 07 · Dialoguri și confirmări'],['feedback','Lot 08 · Acțiuni și încărcare'],['notices','Lot 09 · Indicii și notificări'],['activity','Lot 10 · Activitatea agentului'],['plan','Lot 11 · Planul agentului'],['attachments','Lot 12 · Atașamente și referințe'],['recovery','Lot 13 · Pornire și revenire'],['files','Lot 14 · Arbore și rânduri de fișiere'],['preview','Lot 15 · Previzualizare atașamente'],['navigation','Lot 16 · Command Palette și navigație'],['ai-settings','Lot 17 · Settings AI'],['secondary-settings','Lot 18 · Pluginuri și arhivare'],['git-review','Lot 19 · Git și diff review'],['workspace-tools','Lot 20 · Editor, terminal și controale desktop'],['auxiliary','Lot 21 · Onboarding și automatizări']]) {
    try {
      const manifest=JSON.parse(await fs.readFile(path.join(lotPath(id),'manifest.json'),'utf8'));
      if(['settings','response','menus','controls','dialogs','feedback','notices','activity','plan','attachments','recovery','files','preview','navigation','ai-settings','secondary-settings','git-review','workspace-tools','auxiliary'].includes(id)) {const verification=JSON.parse(await fs.readFile(path.join(lotPath(id),'verification.json'),'utf8'));if(!verification.passed||verification.candidateId!==manifest.candidate.id)continue;}
      let previous=null;try{previous=JSON.parse(await fs.readFile(path.join(lotPath(id),'review-state.json'),'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
      entries.push({id,label,status:reconcileReviewState(previous,manifest.candidate.id).decision});
    }catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return entries;
}
async function readReview(lot) {
  const directory=lotPath(lot);
  const manifest=JSON.parse(await fs.readFile(path.join(directory,'manifest.json'),'utf8'));
  let previous=null;
  try {previous=JSON.parse(await fs.readFile(path.join(directory,'review-state.json'),'utf8'));} catch(error){if(error.code!=='ENOENT')throw error;}
  return {...manifest,availableLots:await availableLots(),state:reconcileReviewState(previous,manifest.candidate.id)};
}
const staticFiles=new Map([
  ['/',[path.join(tool,'index.html'),'text/html; charset=utf-8']],
  ['/review.css',[path.join(tool,'review.css'),'text/css; charset=utf-8']],
  ['/review.js',[path.join(tool,'review.js'),'text/javascript; charset=utf-8']],
  ['/preview-document.html',[path.join(output,'preview','preview-document.html'),'text/html; charset=utf-8']],
]);
const server=http.createServer(async(req,res)=>{
  try {
    const host=`127.0.0.1:${port}`;
    if(req.headers.host!==host)return respond(res,403,{error:'Host local invalid.'});
    const url=new URL(req.url,`http://${host}`);
    const lot=url.searchParams.get('lot')||'composer';
    const statePath=path.join(lotPath(lot),'review-state.json');
    if(url.pathname==='/api/review'&&req.method==='GET')return respond(res,200,await readReview(lot));
    if(url.pathname==='/api/review'&&req.method==='POST') {
      if(req.headers.origin!==`http://${host}` || !req.headers['content-type']?.startsWith('application/json'))return respond(res,403,{error:'Scriere permisă numai din spațiul local de review.'});
      let body='';for await(const chunk of req){body+=chunk;if(body.length>20000)return respond(res,413,{error:'Notă prea mare.'});}
      const action=JSON.parse(body);
      const operation=queue.then(async()=>{
        const review=await readReview(lot);
        const next=applyReviewAction(review.state,action);
        await fs.writeFile(statePath+'.tmp',JSON.stringify(next,null,2));await fs.rename(statePath+'.tmp',statePath);
        return {...review,state:next};
      });
      queue=operation.catch(()=>{});
      return respond(res,200,await operation);
    }
    if(req.method!=='GET')return respond(res,405,{error:'Metodă nepermisă.'});
    let file=staticFiles.get(url.pathname);
    if(['/before.html','/after.html','/before-composer.png','/after-composer.png'].includes(url.pathname))file=[path.join(lotPath(lot),url.pathname.slice(1)),url.pathname.endsWith('.png')?'image/png':'text/html; charset=utf-8'];
    if(['/codevalanche-mark-light.svg','/codevalanche-mark.svg'].includes(url.pathname))file=[path.join(repo,'public',url.pathname.slice(1)),'image/svg+xml'];
    if(!file)return respond(res,404,{error:'Resursă de review inexistentă.'});
    res.writeHead(200,{'content-type':file[1],'cache-control':'no-store','content-security-policy':"default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'self'"});
    res.end(await fs.readFile(file[0]));
  }catch(error){respond(res,/versiune/i.test(error.message)?409:400,{error:error.message});}
});
const requestedPort=Number(process.argv[process.argv.indexOf('--port')+1]??0);
server.listen(process.argv.includes('--port')&&Number.isInteger(requestedPort)?requestedPort:0,'127.0.0.1',async()=>{
  port=server.address().port;
  const session={pid:process.pid,port,url:`http://127.0.0.1:${port}`,repo,output,startedAt:new Date().toISOString()};
  await fs.writeFile(path.join(output,'session.json'),JSON.stringify(session,null,2));
  console.log(JSON.stringify(session));
});
process.on('SIGINT',()=>server.close(()=>process.exit()));
process.on('SIGTERM',()=>server.close(()=>process.exit()));
