import { buildCodevalancheSecretShapeBrowserModules } from "../_helpers/codevalancheSecretShapeBrowserModules.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import test from "node:test"
import ts from "typescript"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { codevalancheNativeButtonModuleMap } from "../_helpers/codevalancheNativeButtonModuleMap.mts"
import { scriptLiteral } from "../_helpers/scriptLiteral.mts"

const root = path.resolve(import.meta.dirname, "../..")
const runtimeRequire = createRequire(import.meta.url)
const compile = (source: string) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText

test("PR editor respects templates and draft changes, failed Stop survives polling and the next click retries stop", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", error => pageErrors.push(error.message))
  t.after(() => { assert.deepEqual(pageErrors, [], "mounted production handlers must not throw") })
  await page.route("http://127.0.0.1/pr-watch-fixture", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/pr-watch-fixture")
  const now = new Date("2026-09-26T12:00:00Z")
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now)

  const modules: Record<string, string> = {}
  for (const [id, file] of Object.entries({
    react: "react.development.js",
    "react/jsx-runtime": "react-jsx-runtime.development.js",
    "react-dom": "react-dom.development.js",
    "react-dom/client": "react-dom-client.development.js",
    scheduler: "scheduler.development.js",
  })) {
    const packageName = id.startsWith("react-dom") ? "react-dom" : id.startsWith("react/") ? "react" : id
    modules[id] = await fs.readFile(path.join(path.dirname(runtimeRequire.resolve(`${packageName}/package.json`)), "cjs", file), "utf8")
  }
  // The reply readers check the engine's answers with the real zod.
  const zod = await build({ stdin: { contents: 'export * from "zod"', resolveDir: root }, bundle: true, format: "cjs", platform: "browser", write: false })
  modules.zod = zod.outputFiles[0]!.text
  modules.panel = compile(await fs.readFile(path.join(root, "app/studio/_components/CodevalancheStudioGitPullRequestsPanel.tsx"), "utf8"))
  modules["@/lib/localization/codevalancheStudioLocalization.ts"] = `exports.translateCodevalancheStudio=key=>({"studio.git.stopWatching":"Stop","studio.git.watchPullRequest":"Watch"}[key]??key);`
  modules["../../../lib/localization/codevalancheStudioLocalization.ts"] = modules["@/lib/localization/codevalancheStudioLocalization.ts"]
  modules["@/lib/localization/codevalancheStudioLocalization"] = modules["@/lib/localization/codevalancheStudioLocalization.ts"]
  modules["@/lib/agent/codevalancheUserFacingFailure"] = compile(await fs.readFile(path.join(root,"lib/agent/codevalancheUserFacingFailure.ts"),"utf8"))
  Object.assign(modules, await buildCodevalancheSecretShapeBrowserModules())
  modules["./codevalancheSecretLikeRedaction.ts"] = compile(await fs.readFile(path.join(root,"lib/agent/codevalancheSecretLikeRedaction.ts"),"utf8"))
  modules["next/navigation"] = `exports.useRouter=()=>({push(){}});`
  modules["@/app/studio/_components/codevalancheStudioGitPullRequestsModel"] = compile(await fs.readFile(path.join(root, "app/studio/_components/codevalancheStudioGitPullRequestsModel.ts"), "utf8"))
  modules["@/app/studio/_components/codevalancheStudioActivityGitModel"] = `
    exports.buildCodevalancheStudioActivityPullRequestFixPrompt=()=>'';
    exports.CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT='pr-fix';
    exports.CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT='watch-fix';`
  modules["@/app/studio/_components/codevalancheStudioConversationData"] = `exports.buildStudioConversationHref=()=>'/studio';`
  modules["@/app/studio/_components/codevalancheStudioChatTimelineFormat"] = `exports.formatCodevalancheStudioClockTime=()=>'';`
  // The panel's shared controls (a10c5b308: Input/Textarea/Select; 852a7e83f:
  // native Button) are the real primitives. The branch Select only renders once
  // "publish staged changes" is ticked, which this fixture never does.
  Object.assign(modules, await codevalancheNativeButtonModuleMap())
  modules["@/components/ui/card"] = compile(await fs.readFile(path.join(root,"components/ui/card.tsx"),"utf8"))
  modules["@/components/ui/banner"] = compile(await fs.readFile(path.join(root,"components/ui/banner.tsx"),"utf8"))
  modules["lucide-react"] = `const React=require('react');for(const name of ['Info','CircleAlert','CircleCheck','TriangleAlert','X'])exports[name]=props=>React.createElement('svg',{'aria-hidden':true,...props});`
  modules["@/components/ui/screen-states"] = compile(await fs.readFile(path.join(root, "components/ui/screen-states.tsx"), "utf8"))
  // screen-states carries BusyIndicator (stacheta 8 Nov 2026), which draws the library spinner.
  modules["@/components/ui/spinner"] = `const React=require('react');exports.Spinner=()=>React.createElement('svg',{'aria-hidden':true});`
  modules["@/components/ui/skeleton"] = compile(await fs.readFile(path.join(root, "components/ui/skeleton.tsx"), "utf8"))
  modules["@/components/ui/input"] = compile(await fs.readFile(path.join(root, "components/ui/input.tsx"), "utf8"))
  modules["@/components/ui/textarea"] = compile(await fs.readFile(path.join(root, "components/ui/textarea.tsx"), "utf8"))
  modules["@/components/ui/checkbox"] = compile(await fs.readFile(path.join(root, "components/ui/checkbox.tsx"), "utf8"))
  // 1.1.0: the list read goes through the PR read client (real), and an open
  // pull request shows its diff stats summary, which is not this fixture's subject.
  modules["./codevalancheStudioPullRequestReadClient.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/codevalancheStudioPullRequestReadClient.ts"), "utf8"))
  modules["../../../lib/codevalanche/workspace/git/prReadModel.ts"] = compile(await fs.readFile(path.join(root, "lib/codevalanche/workspace/git/prReadModel.ts"), "utf8"))
  // The real pull request model now projects diff stats (1.1.0 categorized diff stats).
  for (const [id, file] of Object.entries({
    "../../../lib/codevalanche/workspace/diff-stats/diffStatAdapters.ts": "lib/codevalanche/workspace/diff-stats/diffStatAdapters.ts",
    "../../../lib/codevalanche/workspace/diff-stats/buildDiffStats.ts": "lib/codevalanche/workspace/diff-stats/buildDiffStats.ts",
    "./classifyDiffStatPath.ts": "lib/codevalanche/workspace/diff-stats/classifyDiffStatPath.ts",
    "./diffStatTypes.ts": "lib/codevalanche/workspace/diff-stats/diffStatTypes.ts",
    "../workspaceGeneratedArtifactPolicy.ts": "lib/codevalanche/workspace/workspaceGeneratedArtifactPolicy.ts",
  })) modules[id] = compile(await fs.readFile(path.join(root, file), "utf8"))
  modules["./CodevalancheStudioPullRequestDiffStatsSummary.tsx"] = `exports.CodevalancheStudioPullRequestDiffStatsSummary=()=>null;`
  // f30 / f30b: the review, line-comment and Merge #N controls have mounted tests of their own.
  modules["./CodevalancheStudioPullRequestReviewActions.tsx"] = `exports.CodevalancheStudioPullRequestReviewActions=()=>null;`
  modules["./CodevalancheStudioPullRequestMergeAndComment.tsx"] = `exports.CodevalancheStudioPullRequestMergeAction=()=>null;exports.CodevalancheStudioPullRequestLineComment=()=>null;`
  modules["./codevalancheStudioPullRequestActionsModel.ts"] = compile(await fs.readFile(path.join(root, "app/studio/_components/codevalancheStudioPullRequestActionsModel.ts"), "utf8"))
  // Stacheta 8 Nov 2026: "Creating…" and "Fix requested" are shown where the hidden buttons were (real module).
  modules["./CodevalancheStudioPullRequestPendingStates.tsx"] = compile(await fs.readFile(path.join(root, "app/studio/_components/CodevalancheStudioPullRequestPendingStates.tsx"), "utf8"))
  modules["./useCodevalancheStudioPullRequestDiffStats.ts"] = `exports.CODEVALANCHE_PR_DIFF_STATS_CLIENT_READ_BUDGET_MS=35000;`
  modules["@/components/ui/select"] = `
    const outside=()=>{throw Error('the branch Select is outside this fixture')};
    for(const name of ['Select','SelectContent','SelectItem','SelectTrigger','SelectValue'])exports[name]=outside;`
  // 28 Nov 2026 (Ș3): the panel's own small imports (its error names, the
  // request door, the wake signal, the title prefill …) are loaded from the
  // real files, so a new import does not leave this fixture behind. Every
  // module named above stays as the fixture chose it.
  const origin: Record<string, string> = { panel: "app/studio/_components" }
  const isFile = (candidate: string) => { try { return statSync(path.join(root, candidate)).isFile() } catch { return false } }
  for (let added = true; added;) {
    added = false
    for (const [id, source] of Object.entries(modules)) {
      for (const [, spec] of source.matchAll(/require\("([^"\n]+)"\)/gu)) {
        if (modules[spec!] !== undefined || !(spec!.startsWith(".") || spec!.startsWith("@/"))) continue
        const base = spec!.startsWith("@/") ? spec!.slice(2) : path.posix.join(origin[id] ?? "app/studio/_components", spec!)
        const file = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(isFile)
        if (!file) continue
        const text = readFileSync(path.join(root, file), "utf8")
        modules[spec!] = file.endsWith(".json") ? `module.exports=${text}` : compile(text)
        origin[spec!] = path.posix.dirname(file)
        added = true
      }
    }
  }
  modules["./studioDurableUiStateClient.ts"] = "exports.flushStudioPullRequestProposal=async()=>!globalThis.refuseSave"
  modules.chat = compile(await fs.readFile(path.join(root, "app/studio/_components/containers/useAgentChatPullRequestFixEvents.ts"), "utf8"))
  modules["@/app/studio/_components/codevalancheStudioPullRequestFixDelivery"] = modules["./codevalancheStudioPullRequestFixDelivery.ts"]!
  modules.entry = compile(`
    const React=require('react');const {createRoot}=require('react-dom/client');
    const {CodevalancheStudioGitPullRequestsPanel}=require('panel');
    globalThis.watchPosts=[];globalThis.watchReads=0;
    const watch=(active)=>({active,lastTickAt:null,lastPlan:null,pendingFix:null,merged:null,lastError:null});
    const reply=(body,status=200)=>({ok:status<400,json:async()=>body});
    globalThis.submits=0;globalThis.writes=[];globalThis.reviewTargets=[];
    const pending={...watch(true), conversationId:'thread',pendingFix:{fixKey:'failed',prompt:'Local test',acknowledgedAt:null}};
    globalThis.prWrites=[];
    const summary={number:17,title:'Fix',state:'open',headRefName:'feature',baseRefName:'main',authorLogin:'fixture',url:'https://example.invalid/pull/17',draft:false,
      labels:[],createdAtIso:'2026-09-26T10:00:00Z',updatedAtIso:'2026-09-26T11:00:00Z'};
    globalThis.fetch=async(url,init={})=>{
      if(url.includes('view=template'))return globalThis.badTemplate
        ?reply({ok:false,code:'pull_request_template_unreadable'},409)
        :reply({ok:true,body:'## Template',template:{relativePath:'.github/PULL_REQUEST_TEMPLATE.md',kind:'single',directory:'.github',name:null},canGenerate:!!globalThis.allowModel});
      if(url.includes('view=activity-git'))return reply({ok:true,state:{currentBranch:'feature',defaultBranch:'main'}});
      if(url.includes('view=changes'))return reply({ok:true,changes:{statusToken:'t',staged:[],unstaged:[],untracked:[]}});
      if(init.method==='POST' && !url.includes('/watch')){
        const body=JSON.parse(init.body);prWrites.push(body);
        if(body.generate==='description'){
          if(globalThis.delayGenerate)await new Promise(r=>globalThis.resumeGenerate=r);
          if(globalThis.refuseGenerate)return reply({ok:false,code:'failed'},409);
          return reply({ok:true,suggestion:{title:'Title',body:'## Template filled',template:null,modelId:'fixture',instructionsApplied:false,instructionsSource:'none'}});
        }
        return reply({ok:false,code:'pull_request_template_unreadable',error:'Unreadable template'},409);
      }
      if(globalThis.proposal){
        if(url.includes('/watch')){
          if(init.method==='POST'){
            const {action}=JSON.parse(init.body);
            watchPosts.push(action);
            if(action==='review_fix')reviewTargets.push([new URL(url,location.href).searchParams.get("agentConversationId"),JSON.parse(init.body)]);
            if(action==='review_fix' && globalThis.delayReview)await new Promise(r=>globalThis.resume=r);
            if(action==='acknowledge_fix')pending.pendingFix.acknowledgedAt='accepted';
          }else watchReads++;
          return reply({ok:true,watch:structuredClone(pending)});
        }
        url=url.split('&agentConversationId=')[0].split('?agentConversationId=')[0];
      }
      if(url.includes('?state=open'))return reply({ok:true,state:'open',count:1,pullRequests:[summary]});
      if(url.includes('view=settings'))return reply({settings:{effective:{createDraftPullRequests:false,branchPrefix:'',watchAndFixPullRequests:true,autoMergeWhenReady:false,pullRequestMergeMethod:'merge'}}});
      if(url.endsWith('/pull-requests/17'))return reply({ok:true,pullRequest:{...summary,body:'',headSha:'a'.repeat(40),baseSha:'b'.repeat(40),mergeability:'mergeable',reviewDecision:'none',additions:1,deletions:0,changedFiles:1,commitCount:1,checks:{rollup:'none',total:0,passing:0,failing:0,pending:0,skipped:0,neutral:0,checks:[]}}});
      if(url.endsWith('/pull-requests/17/watch')&&init.method==='POST'){
        const action=JSON.parse(init.body).action;watchPosts.push(action);
        if(watchPosts.length===1)return reply({ok:false,code:'watch_stop_not_saved',error:'Try Stop again.',watch:watch(false)},500);
        return reply({ok:true,watch:watch(false)});
      }
      if(url.endsWith('/pull-requests/17/watch')){watchReads++;return reply({ok:true,watch:watch(watchReads===1)});}
      throw Error('Unexpected request '+url);
    };
    const app=createRoot(document.getElementById('root'));
    const {useAgentChatPullRequestFixEvents}=require('chat');
    function Chat({workspaceId,conversationId,initial}){
      const ref=React.useRef(null);
      const [text,set]=React.useState(initial);
      useAgentChatPullRequestFixEvents({input:{selectedWorkspace:{id:workspaceId},conversationId},chat:{agentPrompt:text},
        isDraftCurrent:true,isCurrent:true,modelAuthorityEpoch:'fixture',
        waitForPermission:async()=>'admitted',submitFix:async()=>{submits++;return false},
        reportFailure:()=>{throw new Error('Reviewing a proposal must not start a turn')},
        dispatch:action=>set(action.prompt),patchActiveComposerDraft:d=>writes.push([workspaceId,conversationId,d.body]),chatInputRef:ref});
      return React.createElement('form',{onSubmit:e=>{e.preventDefault();submits++}},React.createElement('textarea',{ref,value:text,readOnly:true}));
    }
    globalThis.show=(workspaceId,conversationId,initial='')=>{
      globalThis.proposal=true;
      require('./codevalancheStudioAgentCopyScope.ts').setCodevalancheStudioAgentCopyScope(workspaceId,conversationId);
      app.render(React.createElement(React.Fragment,null,
        React.createElement(CodevalancheStudioGitPullRequestsPanel,{workspaceId,conversationId}),
        React.createElement(Chat,{key:workspaceId+conversationId+initial,workspaceId,conversationId,initial})));
    };
    app.render(React.createElement(CodevalancheStudioGitPullRequestsPanel,{workspaceId:'ws'}));
  `)
  const factories = Object.entries(modules).map(([id, source]) => `${scriptLiteral(id)}:function(module,exports,require,process){\n${source}\n}`).join(",")
  await page.addScriptTag({ content: `(()=>{const factories={${factories}},cache={};function require(id){if(cache[id])return cache[id].exports;const module={exports:{}};cache[id]=module;if(!factories[id])throw Error('missing '+id);factories[id](module,module.exports,require,{env:{NODE_ENV:'development'}});return module.exports;}require('entry');})();` })
  // Flush the first React render while the fixture clock is paused; later
  // runFor calls still control the exact watch-poll/retry sequence.
  await page.clock.runFor(50)
  assert.deepEqual(pageErrors, [], "the mounted module graph must be complete")

  await page.getByTestId("git-pull-request-create-open").click()
  const createForm = page.getByTestId("git-pull-request-create")
  assert.equal(await createForm.locator("input[required]").count(), 1, "manual PR title remains editable")
  assert.equal(await createForm.locator("textarea").count(), 1, "manual PR description remains editable")
  assert.equal(await page.getByTestId("git-pull-request-generate").count(), 0, "unavailable PR text generation is hidden")

  const description = createForm.locator("textarea")
  const closeForm = page.getByTestId("git-pull-request-close-form")
  const generate = page.getByTestId("git-pull-request-generate")
  const submitPr = createForm.locator("button[type=submit]")
  assert.equal(await description.inputValue(), "## Template", "repository template without a model")
  assert.deepEqual(await page.evaluate(() => globalThis.prWrites), [], "opening is read-only")
  await closeForm.click()
  await page.getByTestId("git-pull-request-local-form").waitFor()
  await page.evaluate(() => { globalThis.allowModel = true; globalThis.refuseGenerate = true })
  await page.getByTestId("git-pull-request-create-open").click()
  await generate.click()
  await page.getByTestId("git-pull-request-create-error").waitFor()
  assert.equal(await description.inputValue(), "## Template")
  await page.evaluate(() => { globalThis.refuseGenerate = false; globalThis.delayGenerate = true })
  await generate.click()
  await page.waitForFunction(() => !!globalThis.resumeGenerate)
  await closeForm.click()
  await page.evaluate(() => { globalThis.resumeGenerate(); globalThis.resumeGenerate = undefined })
  await page.getByTestId("git-pull-request-create-open").click()
  assert.equal(await description.inputValue(), "## Template", "cancel ignores late generation")
  await generate.click()
  await page.waitForFunction(() => !!globalThis.resumeGenerate)
  await description.fill("My own text")
  await page.evaluate(() => globalThis.resumeGenerate())
  await page.clock.runFor(100)
  assert.equal(await description.inputValue(), "My own text")
  await createForm.locator("input[required]").fill("My own title")
  await submitPr.click()
  // Without a publish step the engine sends no receipt; the refusal itself is shown.
  await page.getByTestId("git-pull-request-create-error").waitFor()
  assert.equal(await description.inputValue(), "My own text")
  await closeForm.click()
  await page.evaluate(() => { globalThis.badTemplate = true })
  await page.getByTestId("git-pull-request-create-open").click()
  await page.getByTestId("git-pull-request-create-error").waitFor()
  assert.equal(await description.inputValue(), "My own text")
  assert.equal(await createForm.locator("input[required]").inputValue(), "My own title")
  assert.equal(await submitPr.count(), 0)
  assert.equal(await generate.count(), 0)
  assert.deepEqual(await page.evaluate(() => globalThis.prWrites), [
    ...Array(3).fill({generate:"description",base:"main"}),
    {title:"My own title",body:"My own text",draft:false},
  ])
  await closeForm.click()
  await page.getByTestId("git-pull-request-17").getByRole("button").click()
  const toggle = page.getByTestId("git-pull-request-watch-toggle")
  await page.waitForFunction(() => globalThis.watchReads === 1)
  assert.equal(await toggle.textContent(), "Stop")
  await toggle.click()
  await page.getByTestId("git-pull-request-watch-error").waitFor()
  await page.clock.runFor(15_000)
  await page.waitForFunction(() => globalThis.watchReads >= 2)
  assert.equal(await toggle.textContent(), "Stop")
  await toggle.click()
  await page.waitForFunction(() => globalThis.watchPosts.length === 2)
  assert.deepEqual(await page.evaluate(() => globalThis.watchPosts), ["stop", "stop"])
  await page.waitForFunction(() => document.querySelector('[data-testid="git-pull-request-watch-toggle"]')?.textContent === "Watch")
  assert.equal(await toggle.textContent(), "Watch")

  const show = async (project: string, thread: string, draft = "") => {
    await page.evaluate(([ws,id,value]) => globalThis.show(ws,id,value), [project,thread,draft])
    await page.clock.runFor(50)
    await page.getByTestId("git-pull-request-17").getByRole("button").click()
    await toggle.waitFor()
  }
  await show("ws", "thread", "keep this")
  await page.clock.runFor(46_000)
  const results = () => page.evaluate(() => [globalThis.watchPosts.slice(2), globalThis.submits, globalThis.writes])
  assert.deepEqual(await results(), [[], 0, []], "polling must neither submit nor acknowledge")
  const take = page.getByTestId("git-pull-request-watch-open-conversation")
  await take.click({timeout:3000})
  await page.clock.runFor(100)
  assert.deepEqual(await results(), [["review_fix"], 0, []], "existing draft is untouched")
  await show("ws", "other")
  await page.clock.runFor(100)
  assert.equal(await take.count(), 0)
  await show("ws", "thread")
  await page.evaluate(() => { globalThis.delayReview = true })
  await take.click()
  await page.waitForFunction(() => !!globalThis.resume)
  await show("second", "thread")
  await page.evaluate(() => { globalThis.delayReview = false; globalThis.resume() })
  await page.clock.runFor(100)
  assert.deepEqual(await results(), [["review_fix","review_fix"], 0, []], "late response after project switch")
  await show("ws", "thread")
  await page.evaluate(() => { globalThis.delayReview = true; globalThis.resume = undefined })
  await take.click()
  await page.waitForFunction(() => !!globalThis.resume)
  await page.evaluate(() => {
    const input = document.querySelector<HTMLTextAreaElement>("form textarea[readonly]")!
    input.value = "typed while waiting"
    globalThis.delayReview = false
    globalThis.resume()
  })
  await page.clock.runFor(100)
  assert.deepEqual(await results(), [["review_fix","review_fix","review_fix"], 0, []], "late read cannot replace typed text")
  await show("ws", "other")
  await show("ws", "thread")
  await page.evaluate(() => { globalThis.refuseSave = true })
  await take.click()
  await page.clock.runFor(17_000)
  assert.deepEqual(await results(), [["review_fix","review_fix","review_fix","review_fix"],0,[["ws","thread","Local test"]]])
  await page.evaluate(() => { globalThis.refuseSave = false })
  await take.click()
  await page.clock.runFor(17_000)
  assert.deepEqual(await results(), [["review_fix","review_fix","review_fix","review_fix","review_fix","acknowledge_fix"],0,[["ws","thread","Local test"]]])
  const target = ["thread", { action: "review_fix", fixKey: "failed", conversationId: "thread",
    headSha: "a".repeat(40), headRefName: "feature", url: "https://example.invalid/pull/17" }]
  assert.deepEqual(await page.evaluate(() => globalThis.reviewTargets), Array(5).fill(target))

  await show("fresh", "thread")
  await page.evaluate(() => { globalThis.badTemplate = false; globalThis.delayGenerate = false })
  await page.getByTestId("git-pull-request-create-open").click()
  assert.equal(await description.inputValue(), "## Template", "a different project has its own form")
  await createForm.locator("input[required]").fill("Keep my title")
  await generate.click()
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-testid="git-pull-request-create"] textarea')?.value === "## Template filled")
  assert.equal(await createForm.locator("input[required]").inputValue(), "Keep my title")
  assert.deepEqual(await page.evaluate(() => globalThis.prWrites.slice(4)), [{generate:"description",base:"main"}])
  await closeForm.click()
  await page.getByTestId("git-pull-request-create-open").click()
  assert.equal(await description.inputValue(), "## Template filled")
  await closeForm.click()
})
