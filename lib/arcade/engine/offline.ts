import type { GameSpec, GraphNode } from "../contracts/v1.ts"
import type { CraftedCampaign } from "../contracts/v2.ts"
import type { CampaignNode } from "./v2.ts"
import { paint,paintV2 } from "./art.ts"
import { wordsV2 } from "../../localization/arcade/engine-v2.ts"

// Fixed controller and styles. Only data changes between exports. CSP hashes
// pin these bytes. Progress lives in the document until it is closed.
const css = `*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:#10141e;color:#f6f7ff;display:grid;place-items:center;font:500 15px/1.35 system-ui,sans-serif}
main{width:min(96vw,480px,max(232px,100dvh - 340px));padding:12px;outline:none}
h1{font-size:clamp(18px,4.7vw,26px);margin:0;overflow-wrap:anywhere;letter-spacing:-.03em}p{margin:7px 0;color:#c5cfdd}
header,footer,nav{display:flex;align-items:center;gap:6px;justify-content:space-between;flex-wrap:wrap}
#board{position:relative;display:grid;aspect-ratio:1;grid-template-columns:repeat(7,1fr);grid-template-rows:repeat(7,1fr);padding:2%;gap:3px;isolation:isolate;border-radius:4%;overflow:hidden}
#bg{position:absolute;width:100%;height:100%;z-index:-1}
#board div{position:relative;border-radius:16%;background:#c2eeff18;box-shadow:inset 0 0 0 1px #effaff26}
#board div.hot{background:repeating-linear-gradient(135deg,#d1314b7a 0 4px,#ff718555 4px 8px);box-shadow:inset 0 0 0 1px #ff8e9b}
#board div img{position:absolute;inset:4%;width:92%;height:92%}
footer{padding:10px 0;font-weight:650}button{background:#263349;color:inherit;border:1px solid #53667c;padding:6px 12px;border-radius:10px;font:inherit;min-height:40px;cursor:pointer}
button:hover{background:#385174}button:focus-visible{outline:2px solid #97ffde;outline-offset:1px}button[aria-disabled=true]{opacity:.48;cursor:default}
nav{flex-wrap:nowrap}nav button{min-width:0;padding:4px;flex:1;font-size:21px}#state{color:#92ffe0}#state:empty{display:none}
@media(max-width:350px){main{padding:5px;font-size:13px}}
[hidden]{display:none!important}#board{touch-action:none;user-select:none}#board img{pointer-events:none}
#progress,#summary{display:flex;gap:6px;justify-content:space-between;margin-top:8px;align-items:center;flex-wrap:wrap}
#progress button{min-width:0;flex:1;padding:3px}#progress button:disabled{opacity:.5;cursor:default}
#progress button[aria-pressed=true],#next{border-color:#7ef4dc;background:#194443;color:#a6f9e9}
#total,#challenge[data-met=true]{color:#92ffe0}#summary{font-size:.92em}#challenge{color:#ffd88a}
main:has(#progress[hidden]){width:min(96vw,480px,max(252px,100dvh - 230px))}
@media(max-height:700px){footer{padding:5px 0}main{padding:5px}}`
const controller = `"use strict";
(()=>{
const get=id=>document.getElementById(id);
const data=JSON.parse(get("data").content.textContent);
const {game,art,text,target}=data;
const levels=game.version===2?game.levels:[game];
const best=levels.map(()=>0),buttons=[];
const display=get("game"),board=get("board"),hero=figure(art.avatar);
const alphabet="LRUDW",keys=["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"," "];
const controls=[...document.querySelectorAll("nav button")];
const fmt=new Intl.NumberFormat(text.lang).format;
let stage,nodes,danger,index,current,left,finished,tiles,stars,box,plate,gate,gesture;
function figure(src){
  const img=document.createElement("img");
  img.alt="";img.src=src;img.draggable=false;
  return img;
}
hero.id="avatar";
get("title").textContent=game.title;
get("reset").textContent=text.reset;
get("next").textContent=text.next;
get("bg").src=art.background;
get("progress").hidden=levels.length===1;
get("challenge").hidden=!target;
get("summary").hidden=levels.length===1&&!target;
levels.forEach((stage,i)=>{
  if(levels.length===1)return;
  const button=document.createElement("button");
  button.type="button";button.dataset.level=i;
  button.addEventListener("click",()=>{if(i!==index&&!button.disabled)load(i)});
  get("progress").append(button);buttons.push(button);
});
function load(i){
  gesture=null;index=i;stage=levels[i];current=0;left=stage.turns;
  nodes=game.version===2?data.graphs[i].map(([cell,box,open,value,...edges])=>
    [cell,0,value<0?"lost":value>0?"won":"playing",Math.max(0,value),edges,box,!!open]):data.nodes;
  danger=data.danger||[[]];
  get("goal").textContent=text[stage.mechanic];
  controls[4].hidden=stage.mechanic!=="avoid";
  tiles=[];stars=[];box=null;plate=null;gate=null;
  board.replaceChildren(get("bg"));
  for(const mark of stage.board.join("")){
    const cell=document.createElement("div");
    const sprite=mark==="#"?art.wall:mark==="!"?(stage.mechanic==="avoid"?art.sentry:art.spike):
      mark==="E"?art.door:mark==="*"?art.star:mark==="B"?art.box:
      mark==="P"?art.portal:mark==="D"?art.barrier:mark==="S"?art.switchOff:"";
    if(sprite){
      const img=figure(sprite);
      cell.append(img);
      if(mark==="*")stars.push(img);
      if(mark==="B"){box=img;box.id="box"}
      if(mark==="D"){gate=img;gate.id="gate"}
      if(mark==="S"){plate=img;plate.id="plate"}
    }
    board.append(cell);tiles.push(cell);
  }
  render();display.focus({preventScroll:true});
}
function render(message=""){
  const [cell,mask,phase,points,,crate,open]=nodes[current];
  const status=phase==="playing"&&!left?"lost":phase;
  finished=status!=="playing";
  const score=points+(status==="won"?left*10*game.difficulty:0);
  if(status==="won")best[index]=Math.max(best[index],score);
  const completed=best.filter(Boolean).length,total=best.reduce((a,b)=>a+b,0);
  buttons.forEach((button,i)=>{
    const label=text.level+" "+fmt(i+1);
    button.disabled=i>completed;
    button.textContent=(best[i]?"✓ ":"")+fmt(i+1);
    button.setAttribute("aria-label",label+(best[i]?" · "+text.score+" "+fmt(best[i]):""));
    button.setAttribute("aria-pressed",String(index===i));
  });
  const hits=finished?[]:danger[(stage.turns-left)%danger.length];
  tiles.forEach((tile,i)=>tile.classList.toggle("hot",hits.includes(i)));
  stars.forEach((img,i)=>{img.hidden=!!(mask&(1<<i))});
  if(box)tiles[crate].append(box);
  if(plate){plate.src=open?art.switchOn:art.switchOff;gate.src=open?art.barrierOpen:art.barrier}
  tiles[cell].append(hero);
  Object.assign(display.dataset,{state:status,score,turns:left,level:index,completed,total,open:!!open});
  get("total").textContent="★ "+text.score+" "+fmt(total);
  const met=target>0&&completed===levels.length&&total>=target;
  get("challenge").textContent=(met?"✓ ":"")+text.challenge+" "+fmt(target);
  get("challenge").dataset.met=String(met);
  get("score").textContent=(levels.length>1?text.level+" "+fmt(index+1)+" · ":text.score+" ")+fmt(score);
  get("left").textContent=text.turns+" "+fmt(left);
  get("state").textContent=status==="won"&&levels.length>1&&completed===levels.length?text.complete:finished?text[status]:message;
  get("next").hidden=status!=="won"||index+1===levels.length;
  for(const button of controls)button.setAttribute("aria-disabled",String(finished));
}
function move(d){
  if(finished||!controls[d]||controls[d].hidden)return;
  const to=nodes[current][4][d];
  if(to<0){render(text.blocked);return}
  current=to;left--;render();
}
controls.forEach((b,d)=>{
  const name=d===4?text.wait:text.arrows[d];
  b.title=name;b.setAttribute("aria-label",name);b.dataset.action=alphabet[d];
  b.addEventListener("click",()=>move(d));
});
get("reset").addEventListener("click",()=>load(index));
get("next").addEventListener("click",()=>{if(!get("next").hidden)load(index+1)});
board.addEventListener("pointerdown",e=>{
  if(finished||!e.isPrimary||e.button!==0)return;
  gesture=[e.pointerId,e.clientX,e.clientY];
  board.setPointerCapture(e.pointerId);
});
board.addEventListener("lostpointercapture",e=>{if(gesture&&e.pointerId===gesture[0])gesture=null});
board.addEventListener("pointerup",e=>{
  if(!gesture||gesture[0]!==e.pointerId)return;
  const x=e.clientX-gesture[1],y=e.clientY-gesture[2];
  gesture=null;
  if(Math.max(Math.abs(x),Math.abs(y))<20)return;
  move(Math.abs(x)>Math.abs(y)?(x<0?0:1):(y<0?2:3));
});
document.addEventListener("keydown",event=>{
  if(event.ctrlKey||event.altKey||event.metaKey||event.isComposing)return;
  if(event.key===" "&&event.target instanceof HTMLButtonElement)return;
  const d=keys.indexOf(event.key);if(d<0)return;
  event.preventDefault();if(!event.repeat)move(d);
});
load(0);
})();`
const policy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
  "connect-src 'none'", "worker-src 'none'", "frame-src 'none'", "img-src data:",
  "style-src 'sha256-yLanfVa9sIYkZ3gwHs9kXB1Lk8p2PfX5UjhTsJw4FO8='",
  "script-src 'sha256-OiOSOqNJQbf0NHuLTfhvsmrcOnzEkBakmm8ZZgEIEc8='",
].join("; ")

type OfflineModel = { game:GameSpec; nodes:GraphNode[]; danger:number[][] } | { game:CraftedCampaign; graphs:CampaignNode[][] }
export function offlineDocument(model:OfflineModel,locale:string,target=0) {
  const game=model.game
  const text=wordsV2(locale,game.version===1?game.board:undefined)
  // Encode the finite V2 graph as numeric rows. Negative means lost, zero
  // means playable and a positive value is the unbonused winning score.
  const source="graphs" in model ? {game,graphs:model.graphs.map(graph=>graph.map(
    ([cell,,status,points,edges,box,open])=>[cell,box,Number(open),status==="lost"?-1:points,...edges]))} : model
  const data = JSON.stringify({...source,text,target,art:game.version===2?paintV2(game):paint(game)})
    .replaceAll("<","\\u003c").replaceAll(">","\\u003e").replaceAll("&","\\u0026")
  return `<!doctype html>
<html lang="${text.lang}" dir="${text.dir}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${model.game.title.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")}</title>
<style>${css}</style></head>
<body>
<main id="game" tabindex="0" aria-labelledby="title">
<header><h1 id="title" dir="auto"></h1><button type="button" id="reset"></button></header>
<div id="progress"></div>
<div id="summary"><b id="total"></b><span id="challenge"></span></div>
<p id="goal"></p>
<div id="board" dir="ltr"><img id="bg" alt=""></div>
<footer role="status"><span id="score"></span><span id="left"></span><strong id="state"></strong><button type="button" id="next" hidden></button></footer>
<nav dir="ltr"><button>←</button><button>→</button><button>↑</button><button>↓</button><button>⌛</button></nav>
</main>
<template id="data">${data}</template><script>${controller}</script>
</body></html>`
}
