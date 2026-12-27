import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import test from "node:test"
import assert from "node:assert/strict"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

registerRepositoryImportResolution()

test("carrying words from A keeps the checkout already chosen in B, never A's checkout", async () => {
  const { carryCodevalancheStudioNewTaskDraft } = await import("../../app/studio/_components/codevalancheStudioNewTaskDraftCarry.ts")
  const environment = { kind: "existing-worktree" as const, path: "C:/B/fix" }
  const writes: unknown[] = []
  carryCodevalancheStudioNewTaskDraft({
    subject: { tenantId: "tenant", userId: "user" }, sourceWorkspaceId: "A", targetWorkspaceId: "B",
    conversationId: "draft-new", body: "Check", references: [], pendingAttachmentCount: 0,
    executionContext: { additionalFolderPaths: [], environment: { kind: "existing-worktree", path: "C:/A/fix" } },
  }, {
    readTarget: () => ({ body: "", attachments: [], executionContext: { additionalFolderPaths: [], environment } }),
    write: (_, workspaceId, __, draft) => { writes.push([workspaceId, draft.body, draft.executionContext?.environment]) },
    clear: () => {},
  })
  assert.deepEqual(writes, [["B", "Check", environment]])
})

test("the project root can be linked and work is shown only in the observed checkout", async () => {
  const { buildCodevalancheEnvironmentOptions, checkoutWorkers, canCreateWorktree, isSameCheckout } = await import("../../app/studio/_components/codevalancheStudioEnvironmentPickerModel.ts")
  const worktrees = ["C:/main", "C:/linked"].map(path => ({
    path, branch: "refs/heads/" + path.slice(3), headOid: "a", bare: false, locked: null, prunable: null, detached: false,
  }))
  assert.equal(isSameCheckout("/project/Copy", "/project/copy"), false)
  assert.equal(isSameCheckout("C:/A/Copy/", "c:\\a\\copy"), true)
  assert.equal(canCreateWorktree({ ...worktrees[1]!, headOid: "0000" }), false)
  const options = buildCodevalancheEnvironmentOptions({ readModel: { worktrees, branches: [] }, projectRoot: "C:/linked", currentCheckoutPath: "C:/linked" })
  assert.deepEqual(options.map(row => [row.kind, row.branch, row.isCurrent]), [["local", "linked", true], ["worktree", "main", false]])
  const workers = checkoutWorkers({
    workspaceId: "B", root: "C:/linked", titles: [{ id: "local", title: "Check" }],
    tasks: [{ conversationId: "agent", title: "Test", agentName: "Ada", state: "working", nativeWorking: true, activeAssignment: true, stale: false, worktreePath: "C:/main" }],
    runs: [
      { workspaceId: "B", workspaceRoot: "C:/linked", conversationId: "agent", liveness: "live" },
      { workspaceId: "A", workspaceRoot: "C:/main", conversationId: "local", liveness: "live" },
      { workspaceId: "B", workspaceRoot: "C:/linked", conversationId: "local", liveness: "stale" },
    ],
  })
  assert.deepEqual(workers("c:/MAIN/"), ["Ada"])
  assert.deepEqual(workers("C:/linked"), [])
})

test("the native launch limitation is available in every interface language", async () => {
  const { CODEVALANCHE_UI_LOCALE_TAGS } = await import("../../lib/localization/codevalancheLocaleCatalog.ts")
  const { manualCheckoutNotice } = await import("../../lib/localization/codevalancheStudioManualCheckoutCopy.ts")
  const notices = CODEVALANCHE_UI_LOCALE_TAGS.map(manualCheckoutNotice)
  assert.ok(new Set(notices).size >= 18)
  for (const notice of notices) assert.match(notice, /Codex.*Claude/u)
})

test("manual picker shares Git reads, ignores late A, and submits B's selected checkout", async t => {
  const taskRoot = "C:/app/local-dev/cws_" + crypto.randomUUID()
  const bundle = await build({ bundle: true, charset: "utf8", write: false, jsx: "automatic", stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioComposerEnvironmentPicker as Picker} from "./app/studio/_components/CodevalancheStudioComposerEnvironmentPicker"
    import {useCodevalancheComposerProjectContext} from "./app/studio/_components/useCodevalancheComposerProjectContext"
    import {useCodevalancheStudioComposerSubmitActions} from "./app/studio/_components/useCodevalancheStudioComposerSubmitActions"
    import {useCodevalancheStudioSidebarBranch} from "./app/studio/_components/codevalancheStudioSidebarCardData"
    import {publishCodevalancheStudioTaskOrder} from "./app/studio/_components/codevalancheStudioTaskOrder"
    import {publishStudioEngineRunningWork} from "./app/studio/_components/codevalancheStudioEngineState"
    import {notificationSessionScope} from "./lib/desktop/notifications/notificationStateRead"
    import {refreshCodevalancheSession} from "./lib/codevalanche/session/codevalancheSessionStore"
    import {installCodevalancheLocalizationSource,refreshCodevalancheLocalization} from "./lib/localization/codevalancheLocalizationRuntime"
    installCodevalancheLocalizationSource(async()=>({settings:{uiLocale:"en",timeFormat:"system"},writable:false}))
    const contexts = {A:{additionalFolderPaths:[],environment:{kind:"existing-worktree",path:"C:/A/saved"}}}
    window.sends = []
    // Tasks outside any project work in a folder the app made; its branch is nobody's choice.
    const ownFolder = { id:"C", name:"Tasks", rootDir:${JSON.stringify(taskRoot)}, gitInitialized:true }
    function App(){
      const [id,select] = React.useState("A")
      window.select = select
      const workspace = { id, name:"Demo", rootDir:"C:/"+id+"/main", gitInitialized:true }
      const branch = useCodevalancheStudioSidebarBranch({ workspace })
      const own = useCodevalancheStudioSidebarBranch({ workspace: ownFolder })
      const form = React.useRef(null), text = React.useRef(null), empty = React.useRef(null)
      const input = { selectedWorkspace:workspace, conversationId:"draft-new", agentPrompt:"Check", chatInputRef:text,
        composerExecutionContext:contexts[id], onChangeComposerExecutionContext:value=>contexts[id]=value,
        onRunAgentLoop:(event,fast,context)=>{event.preventDefault();window.sends.push([id,context.executionContext.environment])} }
      const project = useCodevalancheComposerProjectContext(input, {push(){}})
      const actions = useCodevalancheStudioComposerSubmitActions({ input,...project, composerFormRef:form, fileInputRef:empty,
        folderInputRef:empty, composerKeymap:{}, slashCommandOptions:[], slashCommandMenuRef:empty,
        isNewConversationDraft:true,canSubmitPrompt:true,canSubmitComposerPrompt:()=>true,fastModeAvailability:{available:false},
        composerAttachmentAffordance:{disabledReason:null},fastModeEnabled:false })
      return <form ref={form} onSubmit={actions.handleComposerFormSubmit}>
        <output>{id} {branch}</output><p>{own ?? "no branch"}</p>
        <Picker showComputer workspaceId={id} workspaceRootDir={workspace.rootDir} isGitRepository
          environmentSelection={project.environmentSelection} onSelectEnvironment={project.setEnvironmentSelection}
          onSelectCheckout={actions.handleSelectCheckout}/>
        <section data-testid="outside"><Picker showComputer workspaceId="C" workspaceRootDir={ownFolder.rootDir} isGitRepository
          environmentSelection={null} onSelectEnvironment={()=>{}} onSelectCheckout={()=>{}}/></section>
        <button type="submit">Start</button>
      </form>
    }
    Promise.all([refreshCodevalancheSession(),refreshCodevalancheLocalization()]).then(()=>{
      publishCodevalancheStudioTaskOrder("B",[{id:"task",title:"Verify layout"}])
      publishStudioEngineRunningWork({sessionScope:notificationSessionScope(),loaded:true,error:null,
        items:[{conversationId:"task",workspaceId:"B",liveness:"live",workspaceRoot:"C:/B/copy"}]})
      createRoot(document.getElementById("root")).render(<App/>)
    })
  ` } })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  page.setDefaultTimeout(5000)
  const requests: string[] = []
  const late = Promise.withResolvers<void>()
  await page.route("**/*", async route => {
    const url = new URL(route.request().url())
    if (url.href === "http://127.0.0.1/picker") return route.fulfill({ contentType:"text/html", body:'<div id="root"></div>' })
    if (url.pathname === "/api/codevalanche/auth/session") return route.fulfill({ json:{ ok:true,session:{tenantId:"test",userId:"user"} } })
    const id = /^\/api\/codevalanche\/workspaces\/([ABC])\/git$/u.exec(url.pathname)?.[1]
    if (!id || url.search !== "?view=branches") return route.abort()
    requests.push(id)
    if (id === "C") return route.fulfill({ json: { ok:true,branches:{ branches:[], worktrees:[{ path:taskRoot, branch:"refs/heads/main", headOid:"abc" }] } } })
    if (id === "A") await late.promise
    return route.fulfill({ json: { ok:true,branches:{
      branches:[{shortName:"fix-B-worktree"}],
      worktrees:["main","copy"].map((folder,i)=>({ path:"C:/"+id+"/"+folder, branch:"refs/heads/"+(i?"fix-":"base-")+id, headOid:"abc" })),
    } } })
  })
  await page.goto("http://127.0.0.1/picker")
  // The fixture holds every language, so its own loading is not part of the time limit.
  const started = page.waitForRequest("**/A/git?view=branches", { timeout: 0 })
  await page.addScriptTag({ content:bundle.outputFiles[0]!.text })
  await page.locator("output").waitFor({ timeout: 30_000 }).catch(e=>{ throw Error(errors.join("\n") || String(e)) })
  await started
  const picker = page.getByTestId("codevalanche-composer-environment-picker")
  assert.equal(await picker.textContent(), "saved")
  assert.equal(await page.getByTestId("outside").innerText(), "On this computer", "no branch beside a task outside any project")
  await picker.click()
  await page.getByRole("menuitemradio").filter({hasText:"Local project"}).click()
  await page.evaluate(() => (window as any).select("B"))
  await page.getByText("B base-B").waitFor()
  await picker.click()
  const response = page.waitForResponse("**/A/git?view=branches")
  late.resolve()
  await (await response).finished()
  await page.getByText(/native engine.*Codex.*Claude/u).waitFor()
  const row = page.getByRole("menuitemradio").filter({hasText:"Verify layout"})
  assert.match(await row.innerText(), /fix-B[\s\S]*copy[\s\S]*Verify layout/)
  assert.equal(await page.getByText("fix-A").count(),0)
  await row.click()
  await page.getByText("Start").click()
  assert.deepEqual(await page.evaluate(()=>(window as any).sends), [["B",{kind:"existing-worktree",path:"C:/B/copy"}]])
  await picker.click()
  await page.getByText("New worktree", {exact:true}).click()
  await page.getByText("Start").click()
  assert.deepEqual(await page.evaluate(()=>(window as any).sends.at(-1)), ["B",{kind:"new-worktree",branch:"fix-B-worktree-2",startPoint:"fix-B"}])
  await page.evaluate(()=>(window as any).select("A"))
  await page.getByText("A base-A").waitFor()
  await page.getByText("Start").click()
  assert.deepEqual(await page.evaluate(()=>(window as any).sends.at(-1)), ["A",null])
  await page.evaluate(()=>(window as any).select("B"))
  await page.getByText("B base-B").waitFor()
  assert.equal(await picker.textContent(),"fix-B-worktree-2")
  assert.equal(await page.getByText("no branch").count(), 1)
  assert.deepEqual(requests,["A","B"])
  assert.deepEqual(errors,[])
})
