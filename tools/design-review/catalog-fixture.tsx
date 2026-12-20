import React, {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Files, MoreHorizontal, Zap} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Switch} from '@/components/ui/switch';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {SearchField} from '@/components/ui/search-field';
import {SegmentedControl} from '@/components/ui/segmented-control';
import {Select, SelectTrigger, SelectValue, SelectContent, SelectItem} from '@/components/ui/select';
import {DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuCheckboxItem, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent} from '@/components/ui/dropdown-menu';
import {ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem} from '@/components/ui/context-menu';
import {Dialog, DialogTrigger, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter} from '@/components/ui/dialog';
import {ConfirmDialog} from '@/components/ui/confirm-dialog';
import {SimpleTooltip, TooltipProvider} from '@/components/ui/tooltip';
import {Skeleton} from '@/components/ui/skeleton';
import {Spinner} from '@/app/_components/Spinner';
import {CenterSearchInput, CenterNativeSelect} from '@/app/_components/CenterControls';
import {CodevalancheStudioPanelToggleButton} from '@/app/studio/_components/CodevalancheStudioPanelToggleButton';

type Manifest = {candidateId:string;source:{head:string;dirty:string[]};inventory:{findings:number;ordinaryNativeActions:number;unreviewedNativeFields:number;ordinaryPending:number;exceptions:number;exceptionsStale:number;historicalPositions:number;historicalAdoptionUnproved:number;historicalStillNative:number;sharedUses:number}};
declare global {interface Window {CODEVALANCHE_CATALOG:Manifest;__catalogReady?:boolean;__catalogRefs?:{panel:boolean;search:boolean};__catalogUnexpectedRequests?:string[]}}
const host = window;
const families = [
  ['actions','Acțiuni'], ['fields','Câmpuri și căutare'], ['segments','Segmente'],
  ['menus','Meniuri'], ['selects','Select'], ['dialogs','Dialoguri'], ['feedback','Tooltip și încărcare'],
] as const;

function Source({children}:{children:React.ReactNode}) {
  return <code className="catalog-source">{children}</code>;
}

function CatalogMenu({compact, receipt}:{compact:boolean;receipt:(value:string)=>void}) {
  const [checked,setChecked] = useState(true);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button id={compact?'catalog-menu-compact':'catalog-menu-default'} variant="outline" size="sm"><MoreHorizontal aria-hidden/>{compact?'Compact · 12 px':'Standard · 14 px'}</Button></DropdownMenuTrigger>
    <DropdownMenuContent presentation={compact?'compact':'default'} align="start">
      <DropdownMenuLabel>Acțiuni locale</DropdownMenuLabel>
      <DropdownMenuItem onSelect={()=>receipt('Meniu: deschidere locală')}><Files aria-hidden/>Deschide</DropdownMenuItem>
      <DropdownMenuCheckboxItem checked={checked} onCheckedChange={value=>{setChecked(value);receipt(`Meniu: detalii ${value}`)}}>Arată detalii</DropdownMenuCheckboxItem>
      <DropdownMenuSub><DropdownMenuSubTrigger>Mai multe</DropdownMenuSubTrigger><DropdownMenuSubContent><DropdownMenuItem onSelect={()=>receipt('Submeniu: copie locală')}>Copiază numele</DropdownMenuItem></DropdownMenuSubContent></DropdownMenuSub>
      <DropdownMenuItem disabled>Indisponibil</DropdownMenuItem>
      <DropdownMenuSeparator/>
      <DropdownMenuItem variant="destructive" onSelect={()=>receipt('Meniu: intenție de ștergere, fără operație')}>Șterge local</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function Catalog() {
  const [theme,setTheme] = useState('light');
  const [width,setWidth] = useState('960');
  const [direction,setDirection] = useState('ltr');
  const [reduced,setReduced] = useState(false);
  const [family,setFamily] = useState('all');
  const [receipt,setReceipt] = useState('Interacțiunile modifică numai datele locale ale catalogului.');
  const [query,setQuery] = useState('design');
  const [adapterQuery,setAdapterQuery] = useState('motion');
  const [name,setName] = useState('Codevalanche');
  const [tab,setTab] = useState('files');
  const [density,setDensity] = useState('normal');
  const [track,setTrack] = useState(false);
  const [fast,setFast] = useState(false);
  const [panel,setPanel] = useState(false);
  const [selection,setSelection] = useState('local');
  const [dialog,setDialog] = useState(false);
  const [confirm,setConfirm] = useState(false);
  const [pending,setPending] = useState(false);
  const [error,setError] = useState<string|null>(null);
  const [busy,setBusy] = useState(false);
  const panelRef = useRef<HTMLButtonElement|null>(null);
  const searchRef = useRef<HTMLInputElement|null>(null);
  const refusalTimer = useRef<ReturnType<typeof setTimeout>|null>(null);
  const visible = (id:string) => family === 'all' || family === id;
  useEffect(()=>{
    document.documentElement.classList.toggle('dark',theme==='dark');
    document.documentElement.dir=direction;
    document.documentElement.dataset.catalogReduce=String(reduced);
  },[theme,direction,reduced]);
  useEffect(()=>{
    host.__catalogRefs={panel:panelRef.current instanceof HTMLButtonElement,search:searchRef.current instanceof HTMLInputElement};
    host.__catalogReady=true;
  });
  useEffect(()=>()=>{if(refusalTimer.current!==null)clearTimeout(refusalTimer.current)},[]);
  const record=(value:string)=>setReceipt(value);
  const changeSelection=(value:string)=>{setSelection(value);record(`Select: ${value}`)};
  const section=(id:string,title:string,body:React.ReactNode)=><section hidden={!visible(id)} id={`catalog-${id}`} className="catalog-section"><h2>{title}</h2>{body}</section>;

  return <TooltipProvider delayDuration={150}><main data-studio-viewport className="catalog-page">
    <header className="catalog-header">
      <div><p className="catalog-eyebrow">Codevalanche · biblioteca reală</p><h1>Componente comune</h1><p>Aspectul aprobat, o singură sursă pentru fiecare familie.</p></div>
      <div className="catalog-stamp"><span>Surse curente · {host.CODEVALANCHE_CATALOG.source.head.slice(0,10)}</span><code>{host.CODEVALANCHE_CATALOG.candidateId}</code><a href="/manifest.json" target="_blank" rel="noreferrer">Dovada surselor</a></div>
    </header>
    <div className="catalog-toolbar" aria-label="Condiții de evaluare">
      <label>Temă<Select value={theme} onValueChange={setTheme}><SelectTrigger id="catalog-theme" size="sm"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="light">Luminoasă</SelectItem><SelectItem value="dark">Întunecată</SelectItem></SelectContent></Select></label>
      <label>Lățime<Select value={width} onValueChange={setWidth}><SelectTrigger id="catalog-width" size="sm"><SelectValue/></SelectTrigger><SelectContent>{['360','640','960'].map(value=><SelectItem key={value} value={value}>{value} px</SelectItem>)}</SelectContent></Select></label>
      <label>Direcție<Select value={direction} onValueChange={setDirection}><SelectTrigger id="catalog-direction" size="sm"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="ltr">LTR</SelectItem><SelectItem value="rtl">RTL</SelectItem></SelectContent></Select></label>
      <label className="catalog-switch-label"><Switch id="catalog-reduced" checked={reduced} onCheckedChange={setReduced}/>Mișcare redusă</label>
    </div>
    <nav className="catalog-family-nav" aria-label="Familii de componente"><Button variant={family==='all'?'secondary':'ghost'} size="sm" aria-pressed={family==='all'} onClick={()=>setFamily('all')}>Toate</Button>{families.map(([id,label])=><Button key={id} variant={family===id?'secondary':'ghost'} size="sm" aria-pressed={family===id} onClick={()=>setFamily(id)}>{label}</Button>)}</nav>
    <div className="catalog-canvas" style={{maxWidth:`${width}px`}}>
      {section('actions','Acțiuni și switch',<>
        <Source>components/ui/button.tsx · switch.tsx</Source>
        <div className="catalog-row"><Button onClick={()=>record('Button: acțiune locală')}>Acțiune</Button><Button variant="outline">Secundar</Button><Button variant="ghost" id="catalog-unrelated">Ghost</Button><Button variant="destructive">Distructiv</Button><Button disabled>Dezactivat</Button></div>
        <div className="catalog-pair"><div><h3>Geometrie păstrată</h3><div className="catalog-row catalog-native-row"><Button id="catalog-native" variant="native" size="unstyled" className="grid h-8 w-8 place-items-center rounded-xl border border-[var(--ui-border-subtle)]" aria-label="Acțiune nativă" onClick={()=>record('Native: acțiune locală')}><Files className="h-3 w-3" aria-hidden/></Button><Button variant="native" size="unstyled" className="max-w-[130px] rounded-md border border-[var(--ui-border-subtle)] px-3 py-2" onClick={()=>record('Acțiune cu text pe două linii')}>Acțiune compactă pe două linii</Button></div><Source>Button variant="native" size="unstyled"</Source></div>
        <div><h3>Consumator real · panou Studio</h3><div id="catalog-panel-adapter" className="catalog-native-row"><CodevalancheStudioPanelToggleButton label="Panou local" selected={panel} expanded={panel} controls="catalog-panel-body" buttonRef={panelRef} onClick={()=>{setPanel(value=>!value);record('Panou Studio: toggle local')}}><svg width="22" height="10" viewBox="0 0 22 10" aria-hidden><path d="M1 1h20v8H1z" fill="none" stroke="currentColor"/></svg></CodevalancheStudioPanelToggleButton></div><p id="catalog-panel-body" hidden={!panel}>Conținut local al panoului.</p><Source>CodevalancheStudioPanelToggleButton → Button</Source></div></div>
        <div className="catalog-row"><label className="catalog-switch-label"><Switch id="catalog-track" checked={track} onCheckedChange={value=>{setTrack(value);record(`Switch: ${value}`)}}/>Track</label><Switch id="catalog-icon-switch" variant="icon" aria-label="Mod rapid local" checked={fast} onCheckedChange={value=>{setFast(value);record(`Fast: ${value}`)}} className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--ui-border-subtle)] text-[var(--ui-text-secondary)] data-[state=checked]:text-[var(--ui-brand-accent)]"><Zap className="h-4 w-4" aria-hidden/></Switch><span>Icon · 28 × 28 px</span></div>
      </>)}
      {section('fields','Câmpuri și căutare',<>
        <Source>components/ui/input.tsx · textarea.tsx · search-field.tsx</Source>
        <div className="catalog-pair"><label>Căutare comună<SearchField id="catalog-search" ref={searchRef} value={query} onValueChange={value=>{setQuery(value);record(`Search: ${value}`)}} clearLabel="Golește căutarea" aria-label="Căutare comună"/></label><label>Adaptor real · CenterSearchInput<CenterSearchInput id="catalog-search-adapter" value={adapterQuery} onChange={value=>{setAdapterQuery(value);record(`CenterSearch: ${value}`)}} clearLabel="Golește căutarea adaptorului" aria-label="Căutare prin adaptor"/></label></div>
        <div className="catalog-pair"><label>Nume · strong<Input id="catalog-name" variant="strong" value={name} onChange={event=>setName(event.target.value)}/></label><label>Invalid<Input aria-invalid defaultValue="Valoare incompletă"/></label></div>
        <div className="catalog-pair"><label>Dezactivat<Input disabled value="Indisponibil" readOnly/></label><label>Multiline<Textarea aria-label="Text multiline" defaultValue="Același editor, fără întârzierea tastării."/></label></div>
      </>)}
      {section('segments','Segmente',<>
        <Source>components/ui/segmented-control.tsx · grup / tablist / radiogroup</Source>
        <SegmentedControl role="tablist" ariaLabel="Panouri locale" value={tab} onValueChange={value=>{setTab(value);record(`Tab: ${value}`)}} options={[{value:'files',label:'Fișiere',icon:<Files className="h-3.5 w-3.5" aria-hidden/>,id:'catalog-tab-files',controls:'catalog-tab-body-files'},{value:'changes',label:'Schimbări',id:'catalog-tab-changes',controls:'catalog-tab-body-changes'},{value:'preview',label:'Preview',disabled:true}]}/>
        <div role="tabpanel" id="catalog-tab-body-files" aria-labelledby="catalog-tab-files" hidden={tab!=='files'}>Fișiere · conținut local</div><div role="tabpanel" id="catalog-tab-body-changes" aria-labelledby="catalog-tab-changes" hidden={tab!=='changes'}>Schimbări · conținut local</div>
        <SegmentedControl role="radiogroup" ariaLabel="Densitate locală" value={density} onValueChange={value=>{setDensity(value);record(`Densitate: ${value}`)}} options={[{value:'compact',label:'Compact'},{value:'normal',label:'Normal'},{value:'relaxed',label:'Relaxat'}]}/>
      </>)}
      {section('menus','Meniuri',<>
        <Source>components/ui/dropdown-menu.tsx · presentation default / compact · destructive</Source>
        <div className="catalog-row"><CatalogMenu compact={false} receipt={record}/><CatalogMenu compact receipt={record}/><ContextMenu><ContextMenuTrigger asChild><div tabIndex={0} id="catalog-context" className="catalog-context">Click dreapta · ContextMenu</div></ContextMenuTrigger><ContextMenuContent><ContextMenuItem onSelect={()=>record('ContextMenu: copie locală')}>Copiază</ContextMenuItem><ContextMenuItem variant="destructive" onSelect={()=>record('ContextMenu: intenție locală')}>Șterge local</ContextMenuItem></ContextMenuContent></ContextMenu></div>
      </>)}
      {section('selects','Select',<>
        <Source>components/ui/select.tsx · presentation default / caption / caption-natural / small</Source>
        <div className="catalog-pair">{(['default','caption','caption-natural','small'] as const).map(presentation=><label key={presentation}>{presentation}<Select value={selection} onValueChange={changeSelection}><SelectTrigger id={`catalog-select-${presentation}`} presentation={presentation} className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="local">Local</SelectItem><SelectItem value="workspace">Workspace</SelectItem><SelectItem value="blocked" disabled>Indisponibil</SelectItem></SelectContent></Select></label>)}</div>
        <label>Adaptor real · CenterNativeSelect<CenterNativeSelect value={selection} onChange={changeSelection} options={[{value:'local',label:'Local'},{value:'workspace',label:'Workspace'}]} ariaLabel="Select prin adaptor"/></label>
      </>)}
      {section('dialogs','Dialoguri',<>
        <Source>components/ui/dialog.tsx · confirm-dialog.tsx → alert-dialog.tsx</Source>
        <div className="catalog-row"><Dialog open={dialog} onOpenChange={setDialog}><DialogTrigger asChild><Button id="catalog-open-dialog" variant="outline">Deschide dialogul</Button></DialogTrigger><DialogContent closeLabel="Închide dialogul local"><DialogHeader><DialogTitle>Dialog comun</DialogTitle><DialogDescription>Focus, Escape și închiderea folosesc implementarea reală.</DialogDescription></DialogHeader><label>Nume local<Input aria-label="Nume în dialog" defaultValue="Codevalanche"/></label><DialogFooter><Button variant="outline" onClick={()=>setDialog(false)}>Închide</Button></DialogFooter></DialogContent></Dialog><Button id="catalog-open-confirm" variant="destructive" onClick={()=>{setError(null);setConfirm(true)}}>Confirmare locală</Button></div>
        <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Confirmare locală" objectName="Fixture, fără fișier real" description="Demonstrație locală: pending, apoi o eroare pentru a vedea recuperarea. Nicio operație reală." confirmLabel="Aplică local" pendingLabel="Se verifică local" cancelLabel="Anulează" isPending={pending} error={error} testId="catalog-confirm" onConfirm={()=>{if(pending)return;setPending(true);record('Confirmare locală: pending');refusalTimer.current=setTimeout(()=>{setPending(false);setError('Refuz local de demonstrație. Dialogul rămâne deschis.');record('Confirmare locală: refuz, fără operație')},600)}}/>
      </>)}
      {section('feedback','Tooltip și încărcare',<>
        <Source>components/ui/tooltip.tsx · app/_components/Spinner.tsx · components/ui/skeleton.tsx</Source>
        <div className="catalog-row"><SimpleTooltip label="Tooltip comun"><Button id="catalog-tooltip-default" variant="outline" size="sm">Tooltip standard</Button></SimpleTooltip><SimpleTooltip label="Surface pentru conținutul composerului" variant="surface"><Button id="catalog-tooltip-surface" variant="outline" size="sm">Tooltip surface</Button></SimpleTooltip><Button id="catalog-busy" variant="outline" aria-busy={busy||undefined} onClick={()=>{setBusy(value=>!value);record('Încărcare: stare locală schimbată')}}>{busy?<Spinner size="sm" aria-hidden/>:null}Încărcare locală</Button><Spinner size="sm" aria-hidden/><span aria-live="polite" id="catalog-loading-state">{busy?'În lucru local':'Pregătit'}</span></div>
        <div className="catalog-skeleton"><Skeleton className="h-3 w-3/4"/><Skeleton className="h-3 w-1/2"/></div>
      </>)}
    </div>
    <footer className="catalog-footer"><p id="catalog-receipt">{receipt}</p><p>{host.CODEVALANCHE_CATALOG.inventory.sharedUses} utilizări comune în surse · {host.CODEVALANCHE_CATALOG.inventory.exceptions} excepții semantice potrivite, {host.CODEVALANCHE_CATALOG.inventory.exceptionsStale} excepții nevalide · {host.CODEVALANCHE_CATALOG.inventory.findings} semnalări curente ({host.CODEVALANCHE_CATALOG.inventory.unreviewedNativeFields} câmpuri native nerevizuite, {host.CODEVALANCHE_CATALOG.inventory.ordinaryNativeActions} acțiuni native obișnuite) · {host.CODEVALANCHE_CATALOG.inventory.historicalAdoptionUnproved} din {host.CODEVALANCHE_CATALOG.inventory.historicalPositions} poziții istorice fără dovadă de adopție. Inventarul static nu certifică EXE-ul.</p><a href="http://127.0.0.1:60608/?lot=git-review" target="_blank" rel="noreferrer">Deschide separat cele 21 de comparații aprobate</a></footer>
  </main></TooltipProvider>;
}

export function runCatalog(){createRoot(document.getElementById('root')!).render(<Catalog/>)}
