// Synthetic documents only. Frame hits use postMessage so opaque documents
// never need a page-world cross-origin read.
export const leaf = `<!doctype html><style>body{margin:0}button,input{margin:16px;width:130px;height:34px}#low{margin-top:900px}</style>
<button id="action">Frame action</button><input id="editor" aria-label="Frame input"><div id="shadow"></div><button id="low">Low action</button>
<script>
document.querySelector('#action').setAttribute('data-raw','\\ud800');
const root=document.querySelector('#shadow').attachShadow({mode:'open'});root.innerHTML='<button id="shadowAction">Shadow action</button>';
for(const target of [document,root])target.addEventListener('click',event=>{const el=event.composedPath()[0];if(el.tagName==='BUTTON')top.postMessage({fn5FrameHit:{id:el.id,trusted:event.isTrusted,x:event.clientX,y:event.clientY}},'*')});
document.querySelector('#editor').addEventListener('input',event=>top.postMessage({fn5FrameInput:{value:event.target.value,trusted:event.isTrusted}},'*'));
</script>`;
const attr = text => text.replaceAll('&','&amp;').replaceAll('"','&quot;');
// HTML raw-text parsing recognizes a literal closing script tag even inside
// a JavaScript string. Keep the leaf bytes after JS decoding, while preventing
// its script tag from terminating this outer fixture's bootstrap script.
const inlineJson = value => JSON.stringify(value).replaceAll('<','\\u003c');
export const nested = `<!doctype html><style>body{margin:0}iframe{margin:14px;border:7px solid;width:260px;height:200px;transform:scale(.8) rotate(4deg);transform-origin:top left}</style><iframe id="inner" sandbox="allow-scripts" srcdoc="${attr(leaf)}"></iframe>`;
export const fixture = `<!doctype html><style>body{margin:0;height:2600px}iframe{display:block;width:360px;height:210px;border:9px solid;margin:18px}#transformed{transform:scale(.85) rotate(8deg) skewX(4deg);transform-origin:top left}#offscreen{margin-top:950px}</style>
<script>window.frameHits=[];window.frameInputs=[];addEventListener('message',event=>{if(event.data.fn5FrameHit)frameHits.push(event.data.fn5FrameHit);if(event.data.fn5FrameInput)frameInputs.push(event.data.fn5FrameInput)})</script>
<iframe id="plain" srcdoc="${attr(leaf)}"></iframe>
<iframe id="opaque" sandbox="allow-scripts" srcdoc="${attr(leaf)}"></iframe>
<iframe id="data" src="data:text/html,${encodeURIComponent(leaf)}"></iframe>
<iframe id="nested" sandbox="allow-scripts" srcdoc="${attr(nested)}"></iframe>
<iframe id="transformed" sandbox="allow-scripts" srcdoc="${attr(leaf)}"></iframe>
<iframe id="blob"></iframe><script>document.querySelector('#blob').src=URL.createObjectURL(new Blob([${inlineJson(leaf)}],{type:'text/html'}))</script>
<iframe id="offscreen" sandbox="allow-scripts" srcdoc="${attr(leaf)}"></iframe>
<script>document.querySelector('#opaque').name=String.fromCharCode(0xd800);document.querySelector('#opaque').className=String.fromCharCode(0xd800)</script>`;
export const cases = [
  ['same-origin','#plain >> internal:control=enter-frame >> #action','action'],
  ['opaque-srcdoc','#opaque >> internal:control=enter-frame >> role=button[name="Frame action"]','action'],
  ['opaque-data','#data >> internal:control=enter-frame >> #action','action'],
  ['opaque-nested','#nested >> internal:control=enter-frame >> #inner >> internal:control=enter-frame >> #action','action'],
  ['opaque-shadow','#opaque >> internal:control=enter-frame >> #shadow >> role=button[name="Shadow action"]','shadowAction'],
  ['transformed','#transformed >> internal:control=enter-frame >> #action','action'],
  ['frame-scroll','#opaque >> internal:control=enter-frame >> #low','low'],
  ['parent-scroll','#offscreen >> internal:control=enter-frame >> #action','action'],
  ['blob','#blob >> internal:control=enter-frame >> #action','action'],
  ['nth-frame','iframe >> nth=1 >> internal:control=enter-frame >> button >> nth=0','action'],
  ['any-frame','internal:control=any-frame >> #action','action'],
  ['deep-opaque','#opaque >> internal:control=enter-frame >> #action','action','#opaque >>> #action'],
  ['deep-opaque-shadow','#opaque >> internal:control=enter-frame >> #shadow >> #shadowAction','shadowAction','#opaque >>> #shadow >>> #shadowAction'],
];
