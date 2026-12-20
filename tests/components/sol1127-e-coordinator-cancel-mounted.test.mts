import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("F09: cancelled creation cannot start a new Coordinator POST after its GET resolves late",async t=>{
  const {page,errors}=await openCodevalancheChromiumBundle(t,await buildCodevalancheChromiumBundle({
    entry:`
      import {createCodevalancheStudioHub} from '@/app/studio/_components/codevalancheStudioNewHub.ts';
      import {openProjectCoordinatorConversation} from '@/app/studio/_components/ProjectCoordinatorRow';
      globalThis.conversationPosts=0;globalThis.seeds=0;globalThis.cancel=new AbortController();
      globalThis.fetch=async(url,init)=>{
        if(url==='/api/codevalanche/workspaces')return new Response(JSON.stringify({ok:true,workspace:{id:'fixture',name:'Fixture'}}));
        if(url.endsWith('/projects'))return new Promise(resolve=>{globalThis.finishGet=()=>resolve(new Response(JSON.stringify({ok:true,state:{}}))) });
        if(url.endsWith('/conversations')){globalThis.conversationPosts++;return new Response(JSON.stringify({ok:true,conversation:{id:'coordinator'}}))}
        throw Error('Unexpected fixture request: '+url);
      };
      globalThis.begin=()=>{globalThis.pending=createCodevalancheStudioHub({name:'Fixture',goal:'goal',icon:null,context:{kind:'none'},startRequestId:'csr_fixture_cancel'},
        {fetch:globalThis.fetch,signal:globalThis.cancel.signal,subject:{tenantId:'t',userId:'u'},seed:()=>{globalThis.seeds++;return {ok:true}},openCoordinator:(id,signal)=>openProjectCoordinatorConversation(id,signal)})
        .then(()=>{globalThis.result='success'},error=>{globalThis.result=error.step});};
      globalThis.__ready=true;
    `,
    stubsBySpec:{"lucide-react":CODEVALANCHE_ICON_STUB,"next/navigation":`exports.useRouter=()=>({refresh(){}});`},
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime":`exports.useCodevalancheTextDirection=()=>"ltr";`,
      "app/studio/_components/CodevalancheConversationOptionsMenu":`exports.CodevalancheConversationOptionsMenu=()=>null;`,
    },
  }),{fakeClock:true})
  await page.evaluate(()=>(globalThis as any).begin())
  await page.waitForFunction(()=>typeof (globalThis as any).finishGet==='function')
  await page.evaluate(()=>(globalThis as any).cancel.abort())
  await page.waitForFunction(()=>(globalThis as any).result==='unconfirmed')
  await page.evaluate(()=>(globalThis as any).finishGet())
  await page.clock.runFor(100)
  assert.equal(await page.evaluate(()=>(globalThis as any).conversationPosts),0)
  assert.equal(await page.evaluate(()=>(globalThis as any).seeds),0)
  assert.deepEqual(errors,[])
})
