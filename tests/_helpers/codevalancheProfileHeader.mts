import * as editModel from "../../app/studio/_components/codevalancheProfileEditModel.ts"
import * as model from "../../app/studio/_components/codevalancheProfileSettingsModel.ts"
import { createHookHost, deferred, loadWholeModule } from "./repair-r13/searchReplaceHookHarness.mts"

type Identity = model.CodevalancheProfileIdentity
type Element = { type: unknown; props: Record<string, any> }

const file = "app/studio/settings/_components/CodevalancheProfileSettingsPanel.tsx"
export const settleProfile = async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise(resolve => setImmediate(resolve)) }

function* elements(node: unknown): Generator<Element> {
  if (Array.isArray(node)) { for (const child of node) yield* elements(child); return }
  if (!node || typeof node !== "object" || !("props" in node)) return
  const element = node as Element
  yield element
  for (const value of Object.values(element.props ?? {})) if (value && typeof value === "object") yield* elements(value)
}

/** The real profile header with its real rules; only React's scheduling and the drawing parts are substituted. */
export function openCodevalancheProfileHeader(stored: Identity) {
  const host = createHookHost()
  // The panel's own hooks are not under test: it is asked once for its header.
  const outer = createHookHost()
  let scheduled = outer.react as Record<string, any>
  const react = Object.fromEntries(Object.keys(scheduled).map(name => [name, (...input: unknown[]) => scheduled[name](...input)]))
  const drawn = (name: string) => ({ [name]: name })
  const Panel = loadWholeModule(file, {
    react,
    "../../_components/codevalancheProfileSettingsModel.ts": model,
    "../../_components/codevalancheProfileEditModel.ts": editModel,
    "@/lib/localization/codevalancheSettingsLocalization": { translateCodevalancheSettings: (key: string) => key, formatCodevalancheSettingsHourBucket: String },
    "@/components/ui/icons": { Check: "Check", Pencil: "Pencil", X: "X" },
    "@/components/ui/button": drawn("Button"), "@/components/ui/input": drawn("Input"),
    "@/components/ui/skeleton": { Skeleton: "Skeleton", SkeletonRegion: "SkeletonRegion" },
    "@/components/ui/screen-states": { LoadingState: "LoadingState", EmptyState: "EmptyState", ErrorState: "ErrorState" },
    "../../_components/CodevalancheProfileActivityHeatmap.tsx": drawn("CodevalancheProfileActivityHeatmap"),
    "../../_components/ProviderIcon.tsx": drawn("ProviderOptionLabel"),
    "./CodevalancheProfileShareDialog.tsx": drawn("CodevalancheProfileShareDialog"),
    "@/lib/ui/codevalancheAppearanceRuntime.ts": { useCodevalancheAppearance: () => ({ timestampFormat: "24h" }) },
  }).CodevalancheProfileSettingsPanel

  let identity = stored
  const saves: { identity: Identity; answer: (ok: boolean) => Promise<void> }[] = []
  const onIdentityChange = (next: Identity) => {
    const outcome = deferred<boolean>()
    saves.push({ identity: next, answer: async ok => { if (ok) identity = next; outcome.resolve(ok); await settleProfile() } })
    return outcome.promise
  }
  const tree = outer.render(() => Panel({ snapshot: { kind: "loading" }, identity: stored, onIdentityChange, onRetry() {} }))
  outer.dispose()
  const header = [...elements(tree)].find(element => typeof element.type === "function" && element.type.name === "CodevalancheProfileIdentityHeader")
  if (!header) throw new Error("The profile panel has no identity header.")
  const panel = header.type as (props: Record<string, unknown>) => unknown
  scheduled = host.react
  const draw = () => host.render(() => panel({ identity, onIdentityChange, snapshot: { kind: "loading" } }))
  // Twice: an effect may have changed what the first pass showed.
  const view = () => { draw(); return [...elements(draw())] }
  const named = (id: string) => view().find(element => element.props["data-testid"] === `codevalanche-profile-${id}`)
  const need = (id: string) => { const found = named(id); if (!found) throw new Error(`Not on screen: ${id}`); return found }
  view()
  return {
    saves, view,
    setIdentity(next: Identity) { identity = next; view() },
    press: (id: "edit" | "save" | "cancel") => { need(id).props.onClick() },
    type: (text: string) => { need("name-input").props.onChange({ target: { value: text } }) },
    /** Chooses a file with the file dialog, as the browser reports it. */
    choosePhoto: (photo: { type: string; size: number }) => {
      const input = view().find(element => element.props.type === "file")
      if (!input) throw new Error("Not on screen: the photo choice")
      input.props.onChange({ target: { files: [photo], value: "photo" } })
    },
    removePhoto: () => {
      const button = view().find(element => element.type === "Button" && element.props.children === "common.remove")
      if (!button) throw new Error("Not on screen: Remove")
      button.props.onClick()
    },
    photo: () => view().find(element => element.type === "img")?.props.src as string | undefined,
    photoError: () => view().find(element => typeof element.type === "function" && element.type.name === "CodevalancheProfileAvatarErrorNotice")?.props.message as string | undefined,
    typed: () => need("name-input").props.value as string,
    name: () => need("name").props.children as string,
    saysNotSaved: () => Boolean(named("save-failed")),
    close: () => host.dispose(),
  }
}
