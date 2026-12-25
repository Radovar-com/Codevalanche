// Explicit Node recorder for the opt-in headless production-proxy census.
// No application modules, credentials, models, agents or outbound HTTP.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
if(process.versions.node!=='24.24.0')throw new Error('Census requires explicit Node 24.24.0');
const directory=process.argv[2];
if(!directory||!path.isAbsolute(directory))throw new Error('An isolated census directory is required');
fs.mkdirSync(directory,{recursive:true});
const state={schemaVersion:1,nodeVersion:process.versions.node,pid:process.pid,totalRequests:0,fn6Requests:0,chatPairs:0,byPath:{},byPhase:{}};
const stateFile=path.join(directory,'state.json');
const save=()=>{const temporary=stateFile+'.next';fs.writeFileSync(temporary,JSON.stringify(state,null,2));fs.renameSync(temporary,stateFile);};
const fn6=pathname=>pathname==='/api/codevalanche-desktop/vercel'||pathname==='/api/codevalanche/workspaces/import-github'||/^\/api\/codevalanche\/workspaces\/[^/]+\/(?:github-task|preview(?:\/logs)?|visual-proof|publish|pull-requests(?:\/[^/]+(?:\/watch)?)?)$/.test(pathname);
const server=http.createServer(async(req,res)=>{
  const pathname=new URL(req.url,'http://127.0.0.1').pathname;
  const rawPhase=req.headers['x-fn6-census-phase'];
  const phase=['idle','chat','control','pilot-idle','pilot-chat'].includes(rawPhase)?rawPhase:'other';
  const key=`${req.method} ${pathname}`;
  state.totalRequests++;state.byPath[key]=(state.byPath[key]||0)+1;state.byPhase[phase]=(state.byPhase[phase]||0)+1;
  if(fn6(pathname))state.fn6Requests++;
  fs.appendFileSync(path.join(directory,'receipts.jsonl'),JSON.stringify({atMs:Date.now(),method:req.method,path:pathname,phase,fn6:fn6(pathname)})+'\n');
  res.setHeader('x-fn6-upstream','node');res.setHeader('content-type','application/json');
  try{
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>1_048_576)throw new Error('fixture body limit');chunks.push(chunk);}
    if(pathname!=='/api/fn6-census/chat'||req.method!=='POST'){res.statusCode=404;res.end(JSON.stringify({ok:false,error:'fixture_unowned_path'}));save();return;}
    const input=JSON.parse(Buffer.concat(chunks));
    if(typeof input.user!=='string'||!/^synthetic user \d+$/.test(input.user))throw new Error('fixture input invalid');
    const ordinal=++state.chatPairs;
    const pair={ordinal,phase,user:input.user,assistant:`synthetic assistant ${ordinal}`};
    fs.appendFileSync(path.join(directory,'chat-pairs.jsonl'),JSON.stringify(pair)+'\n');
    save();res.end(JSON.stringify({ok:true,ordinal,assistant:pair.assistant}));
  }catch{save();res.statusCode=400;res.end(JSON.stringify({ok:false,error:'fixture_input_invalid'}));}
});
server.listen(0,'127.0.0.1',()=>{save();fs.writeFileSync(path.join(directory,'ready.json'),JSON.stringify({port:server.address().port,pid:process.pid,nodeVersion:process.versions.node}));process.stdout.write('FN6_CENSUS_NODE_READY\n');});
