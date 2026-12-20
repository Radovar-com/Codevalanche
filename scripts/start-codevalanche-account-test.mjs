// Local real-account test host. Run from the repository after infrastructure setup.
// No user records, authentication results or feedback are simulated here.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {spawn} from 'node:child_process';
const root=path.join(process.env.LOCALAPPDATA,'Codevalanche','AccountsInfra');
const config=JSON.parse(fs.readFileSync(path.join(root,'local-infra.json'),'utf8'));
const service=JSON.parse(fs.readFileSync(path.join(root,'secrets','account-service-local.json'),'utf8'));
const original=JSON.parse(fs.readFileSync(config.secretsPath,'utf8'));
const log=fs.openSync('scratchpad/real-account-next.log','a');
const child=spawn(process.execPath,['node_modules/next/dist/bin/next','dev','--webpack','-H','127.0.0.1','-p','3229'],{env:{...process.env,...service.env},stdio:['ignore',log,log],windowsHide:true});
child.on('error',()=>console.error('Local account server could not start.'));
function proxy(req,res,port,extraHeaders={}){
 const upstream=http.request({hostname:'127.0.0.1',port,path:req.url,method:req.method,headers:{...req.headers,...extraHeaders}},answer=>{res.writeHead(answer.statusCode,answer.headers);answer.pipe(res)});
 upstream.on('error',()=>{if(!res.headersSent)res.writeHead(503,{'content-type':'text/plain'});res.end('Local account server is starting. Refresh shortly.')});req.pipe(upstream);
}
const tls=https.createServer({key:fs.readFileSync(config.tlsKey),cert:fs.readFileSync(config.tlsCert)},(req,res)=>proxy(req,res,3229,{'x-forwarded-proto':'https',host:'localhost:9443'}));
// Next's development client waits for its HMR connection before hydration.
// Tunnel only that local development endpoint, never arbitrary destinations.
tls.on('upgrade',(req,socket,head)=>{
 if(!/^\/_next\/(hmr|webpack-hmr)(?:\?|$)/.test(req.url||'')){socket.destroy();return}
 const upstream=net.connect(3229,'127.0.0.1',()=>{
  upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n`+Object.entries(req.headers).map(([key,value])=>`${key}: ${value}`).join('\r\n')+'\r\n\r\n');
  if(head.length)upstream.write(head);socket.pipe(upstream);upstream.pipe(socket);
 });
 upstream.on('error',()=>socket.destroy());socket.on('error',()=>upstream.destroy());socket.on('close',()=>upstream.destroy());
});
const siteRoot=path.resolve('../Codevalanche.com/dist');
const website=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://127.0.0.1');
 if(url.pathname==='/config.js'){res.setHeader('content-type','text/javascript');return res.end('window.CODEVALANCHE_CONFIG={accountOrigin:"https://localhost:9443",apiOrigin:"https://localhost:9443"};window.CODEVALANCHE_ANALYTICS={measurementId:""};window.CODEVALANCHE_DOWNLOADS={windows:null,"mac-arm":null,"mac-intel":null,linux:null};')}
 const file=path.resolve(siteRoot,'.'+decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname));
 if(!file.startsWith(siteRoot+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);return res.end('Not found')}
 const type={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff2':'font/woff2'}[path.extname(file)]||'application/octet-stream';res.setHeader('content-type',type);
 res.end(fs.readFileSync(file));
});
// Authenticated forwarding to this isolated test inbox; no credentials in the browser.
const inbox=http.createServer((req,res)=>{
 if(!['GET','HEAD'].includes(req.method)){res.writeHead(405);return res.end()}
 const p=https.request({hostname:'localhost',port:8025,path:req.url,method:req.method,headers:{...req.headers,host:'localhost:8025',authorization:'Basic '+Buffer.from(original.mailpitUiUsername+':'+original.mailpitUiPassword).toString('base64')}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)});
 p.on('error',()=>{res.writeHead(503);res.end('Test inbox unavailable')});p.end();
});
tls.listen(9443,'127.0.0.1',()=>console.log('Real account: https://localhost:9443/account'));
website.listen(4184,'127.0.0.1',()=>console.log('Local website: http://127.0.0.1:4184/'));
inbox.listen(4186,'127.0.0.1',()=>console.log('Local test email: http://127.0.0.1:4186/'));
process.on('SIGINT',()=>{child.kill();tls.close();website.close();inbox.close();process.exit(0)});
