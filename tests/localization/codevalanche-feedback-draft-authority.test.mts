import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import * as feedbackSend from "../../app/studio/settings/_components/feedback/codevalancheAccountFeedbackSend.ts"
import * as settingsCopy from "../../lib/localization/codevalancheSettingsLocalization.ts"
import * as accountCopy from "../../lib/codevalanche/session/codevalancheAccountSignalCopy.ts"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

function findProps(node: any, match: (props: any) => boolean): any {
  if (Array.isArray(node)) return node.map(child => findProps(child, match)).find(Boolean)
  const props = node?.props
  return props && (match(props) ? props : findProps(props.children, match))
}

function fixture(t: TestContext) {
  const host = createHookHost()
  t.after(() => host.dispose())
  const held = deferred<void>()
  const deliveries: Parameters<typeof feedbackSend.sendCodevalancheAccountFeedback>[0][] = []
  const unexpected = () => assert.fail("unexpected interaction outside the synthetic send port")
  const leaf = () => null
  const leafNames = (names: string[]) => Object.fromEntries(names.map(name => [name, leaf]))
  const snapshot = () => ({
    authorized: true, sessionGeneration: 1,
    session: { userId: "fixture-actor", identitySource: "supabase-account", sourceVersion: 1 },
  })
  t.mock.method(globalThis, "fetch", unexpected)
  const { CodevalancheProvideFeedbackPanel } = loadWholeModule(
    "app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel.tsx", {
      react: { ...host.react, useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() },
      "@/components/ui/button": { Button: leaf },
      "@/components/ui/checkbox": { Checkbox: leaf },
      "@/components/ui/switch": { Switch: leaf },
      "@/components/ui/textarea": { Textarea: leaf },
      "@/components/ui/select": leafNames(["Select", "SelectContent", "SelectItem", "SelectTrigger", "SelectValue"]),
      "./codevalancheFeedbackAccountContext": {
        useCodevalancheFeedbackAccountContext: () => ({ context: null, state: "idle" }),
        CodevalancheFeedbackAccountContextStatus: unexpected,
        codevalancheFeedbackAccountContextStatusKey: unexpected,
      },
      "./codevalancheAccountFeedbackSend": {
        ...feedbackSend,
        sendCodevalancheAccountFeedback: (draft: typeof deliveries[number]) => {
          deliveries.push(draft)
          return held.promise
        },
      },
      "./codevalancheFeedbackSubmit": {
        resolveCodevalancheFeedbackPlatform: unexpected,
        submitCodevalancheFeedback: unexpected,
      },
      "@/lib/codevalanche/session/codevalancheServiceOrigin.ts": { resolveFeedbackServiceOrigin: () => null },
      "@/lib/codevalanche/session/codevalancheSessionStore.ts": {
        getCodevalancheSessionSnapshot: snapshot,
        getCodevalancheSessionServerSnapshot: snapshot,
        subscribeToCodevalancheSession: unexpected,
      },
      "@/lib/codevalanche/session/codevalancheDesktopAccountSignalsClient.ts": {
        isDesktopAccountSignalsEnabled: () => false,
        restoreDesktopAccountSignalConsent: unexpected,
        setDesktopAccountSignalConsent: unexpected,
        recordDesktopAccountSignalActivity: unexpected,
        sendDesktopAccountSignalFeedback: unexpected,
        isDesktopAccountSignalContextCurrent: unexpected,
      },
      "@/lib/codevalanche/session/codevalancheDesktopAccountAnalytics": {
        readDesktopAnalyticsConsent: () => false,
        setDesktopAnalyticsConsent: unexpected,
        recordDesktopAccountEvent: unexpected,
      },
      "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts": {
        clearCodevalancheErrorReportQueue: unexpected,
        readLastCodevalancheErrorReport: unexpected,
        setCodevalancheErrorReportsConsent: unexpected,
      },
      "@/lib/localization/codevalancheSettingsLocalization": settingsCopy,
      "@/lib/codevalanche/session/codevalancheAccountSignalCopy.ts": accountCopy,
    },
  )
  const render = () => host.render(() => CodevalancheProvideFeedbackPanel())
  const textarea = () => findProps(render(), props => props.id === "codevalanche-feedback-description")
  const review = () => findProps(render(), props => typeof props.checked === "boolean" && typeof props.onChange === "function")
  const submit = () => findProps(render(), props => typeof props["aria-busy"] === "boolean")
  const result = () => findProps(render(), props => props.role === "status" || props.role === "alert")
  const describe = (description: string) => textarea().onChange({ target: { value: description } })
  const chooseCategory = (category: string) => findProps(render(), props => typeof props.onValueChange === "function").onValueChange(category)
  function approveFixtureDraft() {
    review().onChange({ target: { checked: true } })
  }
  render()
  return { deliveries, held, textarea, review, submit, result, describe, chooseCategory, approveFixtureDraft }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

for (const outcome of ["accepted", "refused"] as const) {
  test("a late " + outcome + " result for an old feedback draft cannot publish over new text", async (t) => {
    const form = fixture(t)
    form.describe("Synthetic feedback A")
    form.approveFixtureDraft()
    form.submit().onClick()
    assert.deepEqual(form.deliveries, [{ description: "Synthetic feedback A", category: "general", consent: true }])
    const editor = form.textarea()
    assert.equal(editor.disabled, false)
    editor.onChange({ target: { value: "Synthetic feedback B" } })
    form.approveFixtureDraft()
    assert.equal(form.review().checked, true)

    if (outcome === "accepted") form.held.resolve()
    else form.held.reject(new Error("synthetic delivery refusal"))
    await settle()
    assert.equal(form.textarea().value, "Synthetic feedback B")
    assert.equal(form.result(), undefined, "A's completion must not annotate B")
    assert.equal(form.review().checked, true, "completion of A preserves the fixture's choice for B")
    assert.equal(form.submit()["aria-busy"], false)
    assert.equal(form.deliveries.length, 1)
  })
}

test("an edit can retire a pending result before the next feedback render", async (t) => {
  const form = fixture(t)
  form.describe("Synthetic feedback A")
  form.approveFixtureDraft()
  form.submit().onClick()
  form.describe("Synthetic feedback B")
  form.held.resolve()
  await settle()

  assert.equal(form.result(), undefined, "the first render of B cannot show the old receipt")
  assert.equal(form.textarea().value, "Synthetic feedback B")
  assert.equal(form.deliveries.length, 1)
})

test("returning to the original feedback category does not make the old result current", async (t) => {
  const form = fixture(t)
  form.describe("Synthetic feedback")
  form.approveFixtureDraft()
  form.submit().onClick()
  form.chooseCategory("feature_request")
  form.chooseCategory("something_else")
  form.approveFixtureDraft()
  form.held.resolve()
  await settle()

  assert.equal(form.result(), undefined)
  assert.equal(form.review().checked, true)
  assert.equal(form.submit()["aria-busy"], false)
  assert.deepEqual(form.deliveries, [{ description: "Synthetic feedback", category: "general", consent: true }])
})

test("a confirmed current feedback draft still sends once and shows the normal receipt", async (t) => {
  const form = fixture(t)
  form.describe("Synthetic confirmed feedback")
  form.approveFixtureDraft()
  form.submit().onClick()
  form.submit().onClick()
  assert.equal(form.submit()["aria-busy"], true)
  assert.deepEqual(form.deliveries, [{ description: "Synthetic confirmed feedback", category: "general", consent: true }])
  form.held.resolve()
  await settle()
  assert.equal(form.result()?.role, "status")
  assert.equal(form.result()?.children, accountCopy.accountSignalText("receivedWithoutReference"))
  assert.equal(form.review().checked, false)
  assert.equal(form.submit()["aria-busy"], false)
})

function withBlockedFeedbackStorage(t: TestContext, failure: Error) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const handoffKey = "codevalanche-studio-pending-feedback-diagnostics"
  const attempts: string[] = []
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      sessionStorage: {
        getItem: (key: string) => {
          attempts.push(key)
          return "Synthetic parked diagnostics"
        },
        removeItem: (key: string) => {
          attempts.push(key)
          throw failure
        },
      },
    }),
  })
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else Reflect.deleteProperty(globalThis, "window")
  })
  return { handoffKey, attempts }
}

test("a browser storage denial leaves manual feedback usable without consuming the parked draft", (t) => {
  const { handoffKey, attempts } = withBlockedFeedbackStorage(t, new DOMException("Synthetic storage denial", "SecurityError"))
  const form = fixture(t)
  assert.deepEqual(attempts, [handoffKey, handoffKey])
  assert.equal(form.textarea().value, "")
  form.describe("Synthetic manual feedback")
  assert.equal(form.textarea().value, "Synthetic manual feedback")
})

test("an unexpected parked-feedback failure reaches the error boundary", (t) => {
  const failure = new Error("Synthetic unexpected storage failure")
  withBlockedFeedbackStorage(t, failure)
  assert.throws(() => fixture(t), error => error === failure)
})
