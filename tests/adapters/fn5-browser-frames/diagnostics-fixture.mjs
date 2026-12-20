export const slowDelayMs=700;
export function documentFor(path){
 if(path.startsWith('/leaf?')){const kind=new URL('http://fixture'+path).searchParams.get('kind');return `<!doctype html><link rel=icon href="data:,"><button id=ready>Ready</button><script>console.error('${kind} TOKEN=private');fetch('/failed?kind=${kind}&key=private',{mode:'no-cors'}).catch(()=>{});fetch('/slow?kind=${kind}',{mode:'no-cors'}).catch(()=>{})</script>`}
 if(path==='/popup')return '<!doctype html><link rel=icon href="data:,"><iframe sandbox="allow-scripts" src="/leaf?kind=popup"></iframe>';
 return '<!doctype html><link rel=icon href="data:,"><iframe id=child sandbox="allow-scripts" src="/leaf?kind=main"></iframe><button id=open onclick="window.open(\'/popup\')">Open</button>';
}
