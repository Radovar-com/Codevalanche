import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { analyzeCodevalancheSharedUiSource, scanCodevalancheSharedUi } from "../../scripts/verify-codevalanche-shared-ui.mjs"

const featurePath = "app/studio/_components/Fixture.tsx"
const analyze = (source: string, options: Record<string, unknown> = {}) =>
  analyzeCodevalancheSharedUiSource({ path: featurePath, source, ...options })
const rules = (source: string) => analyze(source).findings.map((item: { rule: string }) => item.rule)

test("the composer textarea takes its focus look from the shared bare variant and no local exception widens it", () => {
  const root = path.resolve(import.meta.dirname, "../..")
  const sourcePath = "app/studio/_components/CodevalancheStudioComposerTextarea.tsx"
  const source = readFileSync(path.join(root, sourcePath), "utf8")
  const contract = JSON.parse(readFileSync(path.join(root, "scripts/codevalanche-shared-ui-contract.json"), "utf8"))
  const check = (text: string) => analyzeCodevalancheSharedUiSource({ path: sourcePath, source: text, interactionExceptions: contract.interactionExceptions })
  assert.match(source, /<Textarea\s+variant="bare"\s+dir="auto"/)
  assert.ok(!contract.interactionExceptions.some((entry: { path: string }) => entry.path === sourcePath), "the composer needs no reviewed focus exception any more")
  assert.deepEqual(check(source).findings, [])
  assert.deepEqual(check(source.replace('dir="auto"', 'dir="ltr"')).findings, [])
  assert.deepEqual(check(source.replace("disabled:cursor-not-allowed", "focus-visible:ring-0 disabled:cursor-not-allowed")).findings.map((item: { rule: string }) => item.rule), ["local-interaction-override"])
  assert.deepEqual(check(source.replace("disabled:cursor-not-allowed", "duration-700 disabled:cursor-not-allowed")).findings.map((item: { rule: string }) => item.rule), ["local-interaction-override"])
})

test("a newly inserted ordinary native action is rejected", () => {
  assert.deepEqual(rules(`export function Fixture() { return <button onClick={save}>Save</button> }`), ["native-control"])
})

for (const [label, barrel] of [
  ["template", 'import { rowSkin } from "./skin"; export const row = `${rowSkin} z-20`'],
  ["imported cn", 'import { cn } from "@/lib/utils"; import { rowSkin } from "./skin"; export const row = cn(rowSkin, "z-20")'],
] as const) test(`imported copied skin tokens survive a static ${label} expression`, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-shared-ui-style-expression-"))
  try {
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }),
      "app/studio/page.tsx": `import { DropdownMenuItem } from "@/components/ui/dropdown-menu"; import { row } from "./barrel"; export default () => <DropdownMenuItem className={row}>Copied</DropdownMenuItem>`,
      "app/studio/barrel.ts": barrel,
      "app/studio/skin.ts": `export const rowSkin = "flex min-h-8 items-center gap-2 rounded-lg px-2 text-platform-caption"`,
      "components/ui/dropdown-menu.tsx": `export const DropdownMenuItem = () => <div />`,
      "lib/ui/overlay-styles.ts": `export const rowSkin = "flex min-h-8 items-center gap-2 rounded-lg px-2 text-platform-caption"`,
      "lib/utils.ts": readFileSync(path.resolve(import.meta.dirname, "../../lib/utils.ts"), "utf8"),
    }
    for (const [relative, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
      writeFileSync(path.join(root, relative), source)
    }
    const contract = { schemaVersion: 1, scopeRoots: ["app/studio"], entrypoints: ["app/studio/page.tsx"], exceptions: [] }
    const report = scanCodevalancheSharedUi({ root, contract })
    writeFileSync(path.join(root, "app/studio/skin.ts"), `export const rowSkin = "duration-700"`)
    const interactionReport = scanCodevalancheSharedUi({ root, contract })
    assert.deepEqual({ skin: report.findings.map((item: { rule: string }) => item.rule), interaction: interactionReport.findings.map((item: { rule: string }) => item.rule) }, { skin: ["copied-family-skin"], interaction: ["local-interaction-override"] })
    writeFileSync(path.join(root, "app/studio/skin.ts"), files["app/studio/skin.ts"])
    assert.equal(report.sharedControls.length, 1)
    assert.equal(report.edges.filter((item: { from: string; to: string | null }) => item.from.startsWith("app/studio/") && item.to === null).length, 0, "all local expression source imports resolve; cn package dependencies remain explicit external boundaries")
    writeFileSync(path.join(root, "app/studio/barrel.ts"), barrel.replace(`"./skin"`, `"@/lib/ui/overlay-styles"`))
    assert.deepEqual(scanCodevalancheSharedUi({ root, contract }).findings, [], "canonical shared style ownership survives the same expression")
    writeFileSync(path.join(root, "app/studio/skin.ts"), `export { row as rowSkin } from "./barrel"`)
    writeFileSync(path.join(root, "app/studio/barrel.ts"), barrel)
    assert.deepEqual(scanCodevalancheSharedUi({ root, contract }).findings, [], "cyclic expression imports terminate without fabricating copied skin tokens")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("comments, string examples, and type-only primitive imports do not become bypasses", () => {
  const report = analyze(`// <button onClick={save}>Save</button>
    import type { Root } from "@radix-ui/react-switch";
    import { type SwitchProps } from "@radix-ui/react-switch";
    const documentation = "<input />";
    export function Fixture() { return <div>{documentation}</div> }`)
  assert.deepEqual(report.findings, [])
  assert.deepEqual(report.runtimeImports, [])
})

test("runtime Radix imports, reexports and literal dynamic imports are rejected", () => {
  for (const source of [
    `import { Root as Toggle } from "@radix-ui/react-switch"; export const Fixture = () => <Toggle />`,
    `export { Root as Toggle } from "@radix-ui/react-switch"`,
    `const primitive = import("@radix-ui/react-switch")`,
    `const primitive = require("@radix-ui/react-switch")`,
  ]) assert.deepEqual(rules(source), ["direct-primitive-import"])
})

test("noninteractive Radix ref utility is valid while a direct dropdown root is rejected", () => {
  assert.deepEqual(rules(`import { useComposedRefs } from "@radix-ui/react-compose-refs"; const ref = useComposedRefs(a, b)`), [])
  assert.deepEqual(rules(`import { Root } from "@radix-ui/react-dropdown-menu"; export const Fixture = () => <Root />`), ["direct-primitive-import"])
})

test("shared controls support imported aliases, namespaces and simple local aliases", () => {
  const report = analyze(`import { Button as SharedAction } from "@/components/ui/button";
    import * as Ui from "@/components/ui/input";
    const Action = SharedAction;
    export function Fixture() { return <><Action variant="native" size="unstyled">Save</Action><Ui.Input /></> }`)
  assert.deepEqual(report.findings, [])
  assert.deepEqual(report.sharedControls.map((item: { family: string }) => item.family), ["button", "input"])
})

test("copied compact menu and select typography skins are rejected on their family", () => {
  assert.deepEqual(rules(`import { DropdownMenuItem as Item } from "@/components/ui/dropdown-menu";
    const rowSkin = "flex min-h-8 items-center gap-2 rounded-lg px-2 text-platform-caption";
    export const Fixture = () => <Item className={rowSkin}>Save</Item>`), ["copied-family-skin"])
  assert.deepEqual(rules(`import { SelectTrigger } from "@/components/ui/select";
    export const Fixture = () => <SelectTrigger className="text-platform-caption leading-4" />`), ["copied-family-skin"])
})

test("canonical imported style constants and unrelated semantic geometry pass", () => {
  assert.deepEqual(rules(`import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
    import { PLATFORM_OVERLAY_COMPACT_ITEM_CLASS as compact } from "@/lib/ui/overlay-styles";
    export const Fixture = () => <DropdownMenuItem presentation="compact" variant="destructive" className={compact}>Delete</DropdownMenuItem>`), [])
  assert.deepEqual(rules(`import { Button } from "@/components/ui/button";
    export const Fixture = () => <Button variant="native" size="unstyled" className="h-7 w-7 text-[11px] hover:bg-red-500">Delete</Button>`), [])
})

test("local timing and focus overrides cannot silently replace shared interaction", () => {
  assert.deepEqual(rules(`import { Button } from "@/components/ui/button";
    export const Fixture = () => <Button className="duration-700 focus-visible:ring-0" />`), ["local-interaction-override"])
})

test("shared timing tokens and an outline reset retain common source ownership", () => {
  assert.deepEqual(rules(`import { Button } from "@/components/ui/button";
    export const Fixture = () => <Button className="focus-visible:outline-none focus-visible:ring-2 duration-[var(--motion-base)] ease-[var(--ease-out)]" />`), [])
  for (const classes of ["duration-150", "duration-200", "ease-[cubic-bezier(0,1,0,1)]", "focus-visible:ring-0"]) assert.deepEqual(rules(`import { Button } from "@/components/ui/button"; export const Fixture = () => <Button className="${classes}" />`), ["local-interaction-override"])
})

test("Tailwind important and variant modifiers cannot hide interaction forks", () => {
  for (const classes of ["focus-visible:ring-0!", "focus-visible:!ring-0", "!focus-visible:ring-0", "dark:focus-visible:ring-0!", "hover:duration-700", "[&:hover]:duration-700!", "hover:transition-all", "dark:active:scale-95!", "hover:ease-[cubic-bezier(0,1,0,1)]"]) {
    assert.deepEqual(rules(`import { Button } from "@/components/ui/button"; export const Fixture = () => <Button className="${classes}" />`), ["local-interaction-override"], classes)
  }
  for (const classes of ["focus-visible:ring-2!", "hover:duration-[var(--motion-base)]!", "dark:hover:!ease-[var(--ease-out)]", "[&:hover]:duration-[var(--motion-base)]"]) {
    assert.deepEqual(rules(`import { Button } from "@/components/ui/button"; export const Fixture = () => <Button className="${classes}" />`), [], classes)
  }
})

test("a reviewed ringless composite field is exact and cannot exempt nearby ordinary fields", () => {
  const source = `import { Input } from "@/components/ui/input"; function Fixture() { return <><Input role="combobox" aria-activedescendant={active} className="focus-visible:ring-0" /><Input className="focus-visible:ring-0" /></> }`
  const exception = { id: "palette-combobox", path: featurePath, context: "Composite palette input", reason: "Its parent owns focus chrome; preserve combobox IDs and keyboard controller.", kind: "domain-composite", mounting: "module-reachable", selector: analyze(source).sharedControls[0].selector }
  const report = analyze(source, { interactionExceptions: [exception] })
  assert.equal(report.findings.length, 1)
  assert.equal(report.sharedControls[0].interactionException.id, "palette-combobox")
  assert.equal(report.sharedControls[1].interactionException, null)
  assert.equal(analyze(source.replace("aria-activedescendant={active}", "aria-activedescendant={other}"), { interactionExceptions: [exception] }).findings.length, 2)
})

test("class tracing ignores controller bodies and the condition that chooses valid geometry", () => {
  assert.deepEqual(rules(`import { Button } from "@/components/ui/button";
    const command = () => "duration-700"; const enabled = command();
    export const Fixture = () => <Button className={enabled ? "h-7" : "h-8"} />`), [])
})

test("a semantic exception is exact, named, reasoned and bounded to one source node", () => {
  const source = `export function Fixture() { return <><input type="file" onChange={choose} /><button onClick={save}>Save</button></> }`
  const native = analyze(source).nativeControls[0]
  const exception = { id: "fixture-file", path: featurePath, context: "Native attachment picker", reason: "Keep native file chooser and exact file events.", kind: "distinct-native-field-or-domain-search", mounting: "module-reachable", selector: native.selector }
  const report = analyze(source, { exceptions: [exception] })
  assert.deepEqual(report.findings.map((item: { rule: string }) => item.rule), ["native-control"])
  assert.equal(report.nativeControls[0].exception.id, "fixture-file")
  assert.equal(report.nativeControls[1].exception, null)
  assert.equal(analyze(source.replace(`<input type="file" onChange={choose} />`, `<input type="file" onChange={choose} /><input type="file" onChange={choose} />`), { exceptions: [exception] }).findings.length, 2)
})

test("a selector survives unrelated line shifts but changing the native behavior loses approval", () => {
  const source = `function Fixture() { return <input type="range" value={effort} onChange={change} /> }`
  const exception = { id: "effort", path: featurePath, context: "Effort range", reason: "Native scalar range semantics.", kind: "distinct-native-field-or-domain-search", mounting: "module-reachable", selector: analyze(source).nativeControls[0].selector }
  assert.deepEqual(analyze(`\n// new import context\n${source}`, { exceptions: [exception] }).findings, [])
  assert.equal(analyze(source.replace("onChange={change}", "onChange={save}"), { exceptions: [exception] }).findings[0].rule, "native-control")
})

test("hidden and development controls remain named exceptions rather than broad exemptions", () => {
  const source = `function Fixture() { return <div hidden aria-hidden="true"><button onClick={refresh}>Refresh</button><button onClick={newAction}>New</button></div> }`
  const exception = { id: "hidden-refresh", path: featurePath, context: "Hidden retained refresh", reason: "Retained legacy DOM/controller contract; no removal proof.", kind: "hidden-legacy", mounting: "render-confirmed-hidden", selector: analyze(source).nativeControls[0].selector }
  const report = analyze(source, { exceptions: [exception] })
  assert.equal(report.nativeControls[0].reachability, "render-confirmed-hidden")
  assert.equal(report.nativeControls[1].reachability, "source-only")
  assert.equal(report.findings.length, 1)
  assert.equal(analyze(source.replace(`hidden aria-hidden="true"`, ""), { exceptions: [exception] }).findings.length, 2)
  assert.equal(rules(`function Fixture() { return process.env.NODE_ENV !== "production" ? <button>Probe</button> : null }`).length, 1)
})

test("hidden helper approval is revoked when a new visible helper call is added", () => {
  const source = `function Action() { return <button onClick={refresh}>Refresh</button> } function Fixture() { return <section hidden><Action /></section> }`
  const exception = { id: "hidden-helper", path: featurePath, context: "Helper only called from retained hidden section", reason: "Retain hidden controller contracts.", kind: "hidden-legacy", mounting: "render-confirmed-hidden", selector: analyze(source).nativeControls[0].selector }
  assert.deepEqual(analyze(source, { exceptions: [exception] }).findings, [])
  assert.equal(analyze(`${source} function Visible() { return <Action /> }`, { exceptions: [exception] }).findings.length, 1)
})

test("hidden helper approval follows bounded identifier aliases and rejects a visible alias call", () => {
  const source = `function Action() { return <button onClick={refresh}>Refresh</button> } function Fixture() { return <section hidden><Action /></section> }`
  const exception = { id: "hidden-alias-helper", path: featurePath, context: "Hidden local helper", reason: "Retain hidden controller contract.", kind: "hidden-legacy", mounting: "render-confirmed-hidden", selector: analyze(source).nativeControls[0].selector }
  const visible = `${source} const FirstAlias = Action; const VisibleAction = FirstAlias; function Visible() { return <VisibleAction /> }`
  assert.equal(analyze(visible, { exceptions: [exception] }).findings.length, 1)
  assert.equal(analyze(visible, { exceptions: [exception] }).nativeControls[0].exception, null)
  const hiddenAlias = source.replace("<Action />", "<HiddenAction />") + ` const HiddenAction = Action;`
  assert.deepEqual(analyze(hiddenAlias, { exceptions: [exception] }).findings, [])
  assert.deepEqual(analyze(`\n// unrelated line shift\n${source} const CycleA = CycleB; const CycleB = CycleA; function Unrelated() { return <CycleA /> }`, { exceptions: [exception] }).findings, [])
})

test("development approval is revoked when its enclosing early-return gate is removed", () => {
  const source = `function Fixture() { if (process.env.NODE_ENV !== "development") return null; return <button onClick={probe}>Probe</button> }`
  const exception = { id: "development-probe", path: featurePath, context: "Development probe action", reason: "Build-time development-only diagnostics.", kind: "development-only", mounting: "development-only", selector: analyze(source).nativeControls[0].selector }
  assert.deepEqual(analyze(source, { exceptions: [exception] }).findings, [])
  assert.equal(analyze(source.replace(`if (process.env.NODE_ENV !== "development") return null;`, ""), { exceptions: [exception] }).findings.length, 1)
})

test("an existing canonical adapter permits only its exact implementation node", () => {
  const source = `export function Fixture() { return <button role="tab" aria-selected={selected} /> }`
  const adapter = { path: featurePath, context: "Canonical link segment adapter", reason: "Existing shared segment implementation; selected export is separately unmounted.", kind: "existing-shared-adapter", mounting: "confirmed-not-rendered", selector: analyze(source).nativeControls[0].selector }
  const report = analyze(source, { canonicalAdapters: [adapter] })
  assert.deepEqual(report.findings, [])
  assert.equal(report.nativeControls[0].canonicalAdapter.context, "Canonical link segment adapter")
  assert.equal(analyze(source.replace("selected}", "other}"), { canonicalAdapters: [adapter] }).findings.length, 1)
})

test("canonical adapters require complete finite reviewed metadata before suppressing a native control", () => {
  const source = `function Fixture() { return <button onClick={save}>Save</button> }`
  const selector = analyze(source).nativeControls[0].selector
  const valid = { path: featurePath, selector, context: "Reviewed canonical segment adapter", reason: "Existing shared segment implementation.", kind: "existing-shared-adapter", mounting: "confirmed-not-rendered" }
  const malformed = [
    { path: featurePath, selector },
    { ...valid, path: "app/studio/**" },
    { ...valid, context: "" },
    { ...valid, reason: " " },
    { ...valid, kind: "ordinary-save" },
    { ...valid, mounting: "" },
    { ...valid, mounting: "assumed-visible" },
    { ...valid, selector: { ...selector, owner: "" } },
    { ...valid, selector: { ...selector, tag: "Button" } },
    { ...valid, selector: { ...selector, occurrence: 0 } },
    { ...valid, selector: { ...selector, fingerprint: "invalid" } },
    { ...valid, selector: { ...selector, contextFingerprint: "invalid" } },
  ]
  for (const adapter of malformed) assert.throws(() => analyze(source, { canonicalAdapters: [adapter] }), /adapter/u)
  assert.deepEqual(analyze(source, { canonicalAdapters: [valid] }).findings, [])
})

test("exceptions without a finite selector, context or reason fail closed", () => {
  for (const exception of [
    { path: "app/studio/**", context: "Everything", reason: "Legacy", selector: { tag: "button" } },
    { id: "empty", path: featurePath, selector: analyze(`function Fixture() { return <button /> }`).nativeControls[0].selector },
  ]) assert.throws(() => analyze(`<button />`, { exceptions: [exception] }), /exception/u)
})

test("malformed source fails closed instead of producing a reassuring empty inventory", () => {
  assert.throws(() => analyze(`function Fixture() { return <<<broken }`), /parse/u)
})

test("repo scan follows runtime aliases/reexports and records unmounted and opaque boundaries honestly", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-shared-ui-"))
  try {
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { resolveJsonModule: true, paths: { "@/*": ["./*"], "@controls/*": ["components/ui/*"] } } }),
      "app/studio/page.tsx": `import { Action } from "./actions"; import { LocalAction } from "./local-actions"; import data from "./data.json"; import type { Old } from "./type-only"; export default function Page() { return <><Action /><LocalAction className="duration-700" /></> }`,
      "app/studio/local-actions.tsx": `import { Button as UiAction } from "@controls/button"; const ExportAction = UiAction; export { ExportAction as LocalAction }`,
      "app/studio/data.json": JSON.stringify({ theme: "light" }),
      "app/studio/actions.tsx": `export { Button as Action } from "@controls/button"; export const Late = () => import("./late")`,
      "app/studio/late.tsx": `import { DropdownMenuItem } from "@controls/dropdown-menu"; import { row as copied } from "./styles"; export const Late = () => <><button>Late action</button><DropdownMenuItem className={copied}>Copied</DropdownMenuItem></>`,
      "app/studio/styles.ts": `export { rowSkin as row } from "./copied-styles"`,
      "app/studio/copied-styles.ts": `export const rowSkin = "flex min-h-8 items-center gap-2 rounded-lg px-2 text-platform-caption"`,
      "app/studio/type-only.tsx": `export const Old = () => <button>Type-only</button>`,
      "components/ui/button.tsx": `export const Button = () => <button />`,
      "components/ui/dropdown-menu.tsx": `export const DropdownMenuItem = () => <div />`,
    }
    for (const [relative, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
      writeFileSync(path.join(root, relative), source)
    }
    const report = scanCodevalancheSharedUi({ root, contract: { schemaVersion: 1, scopeRoots: ["app/studio"], entrypoints: ["app/studio/page.tsx"], exceptions: [], mountingEvidence: [], opaqueBoundaries: [{ path: "app/studio/late.tsx", kind: "external page DOM", reason: "Host JSX is checked; arbitrary embedded content is opaque." }] } })
    assert.equal(report.findings.length, 4)
    assert.equal(report.findings.filter((item: { rule: string }) => item.rule === "copied-family-skin").length, 1)
    assert.equal(report.findings.filter((item: { rule: string }) => item.rule === "local-interaction-override").length, 1)
    assert.equal(report.findings.find((item: { path: string }) => item.path.endsWith("late.tsx")).reachability, "module-reachable")
    assert.equal(report.findings.find((item: { path: string }) => item.path.endsWith("type-only.tsx")).reachability, "source-only")
    const sharedAction = report.sharedControls.find((item: { path: string }) => item.path === "app/studio/page.tsx")
    assert.ok(sharedAction)
    assert.equal(sharedAction.family, "button")
    assert.equal(report.opaqueBoundaries.length, 1)
    const typeOnlyModule = report.modules.find((item: { path: string }) => item.path.endsWith("type-only.tsx"))
    assert.ok(typeOnlyModule)
    assert.equal(typeOnlyModule.runtimeImporters.length, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

for (const [label, barrel] of [
  ["import and local reexport", `import { rowSkin } from "./skin"; export { rowSkin as row }`],
  ["import, local alias and local reexport", `import { rowSkin } from "./skin"; const alias = rowSkin; const row = alias; export { row }`],
] as const) test(`copied class skin remains rejected through ${label}`, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-shared-ui-style-export-"))
  try {
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }),
      "app/studio/page.tsx": `import { DropdownMenuItem } from "@/components/ui/dropdown-menu"; import { row } from "./barrel"; export default () => <DropdownMenuItem className={row}>Copied</DropdownMenuItem>`,
      "app/studio/barrel.ts": barrel,
      "app/studio/skin.ts": `export const rowSkin = "flex min-h-8 items-center gap-2 rounded-lg px-2 text-platform-caption"`,
      "components/ui/dropdown-menu.tsx": `export const DropdownMenuItem = () => <div />`,
      "lib/ui/overlay-styles.ts": `export const rowSkin = "flex min-h-8 items-center gap-2 rounded-lg px-2 text-platform-caption"`,
    }
    for (const [relative, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
      writeFileSync(path.join(root, relative), source)
    }
    const contract = { schemaVersion: 1, scopeRoots: ["app/studio"], entrypoints: ["app/studio/page.tsx"], exceptions: [] }
    const report = scanCodevalancheSharedUi({ root, contract })
    assert.deepEqual(report.findings.map((item: { rule: string }) => item.rule), ["copied-family-skin"])
    assert.equal(report.sharedControls.length, 1)
    assert.equal(report.edges.filter((item: { to: string | null }) => item.to === null).length, 0)
    writeFileSync(path.join(root, "app/studio/barrel.ts"), barrel.replace(`"./skin"`, `"@/lib/ui/overlay-styles"`))
    assert.deepEqual(scanCodevalancheSharedUi({ root, contract }).findings, [])
    writeFileSync(path.join(root, "app/studio/skin.ts"), `export { row as rowSkin } from "./barrel"`)
    writeFileSync(path.join(root, "app/studio/barrel.ts"), barrel)
    assert.deepEqual(scanCodevalancheSharedUi({ root, contract }).findings, [], "cyclic source aliases stay bounded and cannot fabricate literal class values")
  } finally { rmSync(root, { recursive: true, force: true }) }
})
