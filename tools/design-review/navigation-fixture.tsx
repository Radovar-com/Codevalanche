import React, {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Search} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {CodevalancheStudioCommandPalette} from '@/app/studio/_components/CodevalancheStudioCommandPalette';
import {useCodevalancheStudioDialogOpenState} from '@/app/studio/_components/useCodevalancheStudioPanelFocusReturn';
import type {CodevalancheStudioCommandPaletteAction} from '@/app/studio/_components/codevalancheStudioCommandPaletteModel';

type Scenario = 'overview'|'search'|'empty'|'long'|'appearance'|'rtl'|'reopen';
type ReviewWindow = Window & {REVIEW_VERSION?:string;REVIEW_CANDIDATE_ID?:string};
const reviewWindow=window as ReviewWindow;
const scenarios=new Set<Scenario>(['overview','search','empty','long','appearance','rtl','reopen']);
const descriptions:Record<Scenario,string>={
  overview:'Paleta reală, cu aceleași 12 acțiuni, shortcut-uri și densitate. Arrow Up/Down și Home/End păstrează rezultatul activ în zona vizibilă.',
  search:'Căutarea „terminal” este introdusă o singură dată în Input-ul real. Modelul real filtrează și ordonează rezultatele.',
  empty:'O căutare fără rezultate trece prin filtrul real. Nu există acțiuni sintetice sau placeholder-uri noi.',
  long:'Lista completă primește o apăsare End de exemplu. Before selectează ultimul rând în afara zonei vizibile; After îl aduce în listă.',
  appearance:'Căutarea „theme” folosește catalogul și modelul reale. Selecția modifică numai preferința din memoria fixture-ului.',
  rtl:'Direcție RTL reală pe document. Iconițele, textul și shortcut-urile păstrează dimensiunile existente.',
  reopen:'Tastează o căutare, închide cu Escape și redeschide. Query-ul se golește și focusul revine la openerul real.',
};
const css=`
.review-navigation-fixture{height:100vh;min-height:0;overflow:auto;background:var(--ui-bg-page);color:var(--ui-text-primary)}
.review-navigation-context{display:flex;min-height:48px;align-items:center;justify-content:space-between;gap:16px;padding:8px 20px;border-bottom:1px solid var(--ui-border-subtle);font-size:11px;color:var(--ui-text-muted)}
.review-navigation-context strong{font-size:12px;font-weight:600;color:var(--ui-text-primary)}
.review-navigation-column{width:calc(100% - 48px);max-width:640px;margin:24px auto;display:flex;flex-direction:column;gap:18px}
.review-navigation-heading{margin:0 0 8px;font-size:18px;line-height:1.4;font-weight:600}
.review-navigation-description{margin:0;max-width:64ch;font-size:12px;line-height:1.6;color:var(--ui-text-secondary)}
.review-navigation-receipt{margin:0;padding:12px 16px;border:1px solid var(--ui-border-subtle);border-radius:var(--ui-radius-sm);background:var(--ui-bg-surface);font-size:11px;line-height:1.6;color:var(--ui-text-secondary)}
.review-navigation-column[data-open=true]{opacity:0;pointer-events:none}
@media(max-width:540px){.review-navigation-context{padding:8px 16px;gap:4px;flex-wrap:wrap}.review-navigation-column{width:calc(100% - 32px);margin-block:20px}}
`;

function NavigationScene({scenario}:{scenario:Scenario}) {
  const [open,setOpen,returnFocusRef]=useCodevalancheStudioDialogOpenState();
  const openerRef=useRef<HTMLButtonElement>(null);
  const seeded=useRef(false);
  const [actions,setActions]=useState<CodevalancheStudioCommandPaletteAction[]>([]);
  const [receipt,setReceipt]=useState('Selecțiile sunt capturate local. Nu se deschid terminale, foldere, ferestre sau pagini externe.');
  const openPalette=()=>{openerRef.current?.focus({preventScroll:true});setOpen(true)};
  useEffect(()=>{openPalette()},[]);
  useEffect(()=>{
    if(!open||seeded.current)return;
    // Scenario setup drives the REAL input and keyboard handler once. It never
    // replaces the palette model, option list, active index or action routing.
    const seed=()=>{
      const input=document.querySelector<HTMLInputElement>('[data-testid="codevalanche-studio-command-palette"] [role="combobox"]');
      if(!input)return false;
      const query=scenario==='search'?'terminal':scenario==='empty'?'qzx-no-result-987':scenario==='appearance'?'theme':'';
      if(query){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,query);input.dispatchEvent(new Event('input',{bubbles:true}));}
      if(scenario==='long')input.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}));
      seeded.current=true;document.documentElement.dataset.reviewNavigationSeeded='true';return true;
    };
    if(seed())return;
    const observer=new MutationObserver(()=>{if(seed())observer.disconnect()});
    observer.observe(document.body,{childList:true,subtree:true});return()=>observer.disconnect();
  },[open,scenario]);
  useEffect(()=>{
    const capture=(event:Event)=>{const detail=(event as CustomEvent<{preference:string;codeThemeIds:Record<string,string>}>).detail;setReceipt('Preferință capturată în memorie: '+JSON.stringify(detail)+'. Profilul aplicației rămâne neatins.')};
    window.addEventListener('review-navigation-appearance',capture);return()=>window.removeEventListener('review-navigation-appearance',capture);
  },[]);
  function selectAction(action:CodevalancheStudioCommandPaletteAction){setActions(current=>[...current,action]);setReceipt(`Acțiune capturată local: ${action}. Niciun efect nativ sau backend executat.`)}
  return <main data-studio-viewport className="review-navigation-fixture" data-palette-open={String(open)}>
    {!open?<header className="review-navigation-context"><strong>Lot 16 · Navigare și paleta de comenzi</strong><span>Componentă și modele reale · callbacks locale</span></header>:null}
    <section className="review-navigation-column" data-open={String(open)}>
      {!open?<div><h1 className="review-navigation-heading">Paleta de comenzi</h1><p className="review-navigation-description">{descriptions[scenario]}</p></div>:null}
      <div><Button ref={openerRef} variant="secondary" size="sm" data-testid="review-navigation-open" onClick={openPalette}><Search/>Deschide paleta</Button></div>
      <output data-testid="review-navigation-actions">{JSON.stringify(actions)}</output>
      <p className="review-navigation-receipt" data-testid="review-navigation-receipt" role="status">{receipt}</p>
    </section>
    <CodevalancheStudioCommandPalette open={open} onOpenChange={setOpen} onSelectAction={selectAction} returnFocusRef={returnFocusRef}/>
  </main>;
}

function NavigationFixture() {
  const [scenario,setScenario]=useState<Scenario>('overview');
  const [annotating,setAnnotating]=useState(false);
  const readySent=useRef(false),version=reviewWindow.REVIEW_VERSION;
  useEffect(()=>{document.documentElement.dataset.reviewScenario=scenario;document.documentElement.dir=scenario==='rtl'?'rtl':'ltr';document.documentElement.dataset.reviewNavigationSeeded='false'},[scenario]);
  useEffect(()=>{
    const receive=(event:MessageEvent)=>{
      if(event.source!==window.parent||event.origin!==location.origin||event.data?.type!=='review-settings')return;
      document.documentElement.classList.toggle('dark',event.data.theme==='dark');
      document.documentElement.dataset.reviewReduce=event.data.reducedMotion?'true':'false';setAnnotating(Boolean(event.data.annotating));
      if(scenarios.has(event.data.scenario)&&event.data.scenario!==scenario)setScenario(event.data.scenario as Scenario);
    };
    window.addEventListener('message',receive);return()=>window.removeEventListener('message',receive);
  },[scenario]);
  useEffect(()=>{if(readySent.current)return;readySent.current=true;window.parent.postMessage({type:'review-ready',version,candidateId:reviewWindow.REVIEW_CANDIDATE_ID},location.origin)},[version]);
  useEffect(()=>{
    if(!annotating)return;
    const select=(event:MouseEvent)=>{
      const target=(event.target as HTMLElement).closest('button,input,[role="dialog"],[role="listbox"],[data-testid]') as HTMLElement|null;
      if(!target)return;event.preventDefault();event.stopPropagation();document.querySelectorAll('[data-review-selected]').forEach(el=>el.removeAttribute('data-review-selected'));target.setAttribute('data-review-selected','true');
      const testId=target.getAttribute('data-testid'),aria=target.getAttribute('aria-label');
      const selector=target.id?'#'+CSS.escape(target.id):testId?'[data-testid='+JSON.stringify(testId)+']':aria?target.tagName.toLowerCase()+'[aria-label='+JSON.stringify(aria)+']':buildElementPath(target);
      const label=aria||target.textContent?.trim().slice(0,100)||testId||target.tagName.toLowerCase();
      window.parent.postMessage({type:'review-element',version,candidateId:reviewWindow.REVIEW_CANDIDATE_ID,element:{selector,label},scenario},location.origin);
    };
    const cancel=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();window.parent.postMessage({type:'review-selection-cancel',version,candidateId:reviewWindow.REVIEW_CANDIDATE_ID},location.origin)}};
    document.addEventListener('click',select,true);document.addEventListener('keydown',cancel,true);return()=>{document.removeEventListener('click',select,true);document.removeEventListener('keydown',cancel,true)};
  },[annotating,scenario,version]);
  return <><style>{css}</style><NavigationScene key={scenario} scenario={scenario}/></>;
}
function buildElementPath(element:HTMLElement):string {
  const parts:string[]=[];let current:HTMLElement|null=element;
  while(current&&current!==document.body){const tag=current.tagName.toLowerCase(),siblings=current.parentElement?Array.from(current.parentElement.children).filter(child=>child.tagName===current!.tagName):[current];parts.unshift(tag+':nth-of-type('+(siblings.indexOf(current)+1)+')');current=current.parentElement}
  return 'body > '+parts.join(' > ');
}
export function runNavigationFixture(){createRoot(document.getElementById('root')!).render(<NavigationFixture/>)}
