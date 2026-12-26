"use client"
import { useMemo, useState, type ReactNode, type RefObject } from "react"
import { CodevalancheStudioPageBoard } from "./CodevalancheStudioPageBoard"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { Color, NumberField, Parameter } from "./CodevalancheStudioPageFields"
import { createPortal } from "react-dom"
import { Switch } from "@/components/ui/switch"
import { Input } from "@/components/ui/input"
import { ArrowUp, ArrowDown, Trash2 } from "@/components/ui/icons"
import { Textarea } from "@/components/ui/textarea"
import { PAINTED_COLORS } from "@/lib/ui/painted-colors.ts"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Check, Copy, Crosshair, LayoutGrid, PanelRight, Settings, MessageSquare, MousePointer2, MousePointerClick, Palette, Pencil, RotateCcw, RotateCw, Send, X } from "@/components/ui/icons"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { PagePick } from "@/lib/desktop/codevalanchePageFrameMessages"
import type { PageDocument } from "./codevalancheStudioPublishedPages"
import type { PageFrameControl } from "./CodevalancheStudioPageFrame"
import { useCodevalanchePageEdits, type PageEditPorts } from "./useCodevalanchePageEdits"

export type PageTool = "interact" | "point" | "adjust" | "comment" | "edit" | "arrange"
const tools = [
  ["interact", MousePointer2], ["point", MousePointerClick], ["adjust", Settings], ["comment", MessageSquare], ["edit", Pencil], ["arrange", LayoutGrid],
] as const
const toHex = (rgb: string | undefined, fallback: string) => {
  const values = rgb?.match(/^rgb\((\d+), (\d+), (\d+)\)$/u)
  return values ? "#" + values.slice(1).map(n => Number(n).toString(16).padStart(2, "0")).join("") : fallback
}

type Edits = ReturnType<typeof useCodevalanchePageEdits>
function Inspector({ edits, pick, global, appearance, host }: { host: Props; appearance: boolean; edits: Edits; pick: PagePick | null; global: boolean }) {
  const { model, change, changes } = edits
  if (!model) return <p role="status">{t("studio.artifacts.loading")}</p>
  if (!pick && !global) return <p className="text-[var(--ui-text-muted)]">{t("studio.artifacts.inlineHint")}</p>
  const selector = global ? "html" : pick!.selector
  const target = model.index.targets.get(selector)
  const row = changes.find(r => r.selector === selector)
  const original = row?.text ?? target?.text
  if (!target || (!global && (target.node.tagName !== pick?.tag ||
    (original !== undefined && original.replace(/\s+/gu," ").trim().slice(0,120) !== (pick?.elementText ?? "") && row?.text === undefined)))) {
    return <div role="status" className="flex items-center justify-between gap-2">{t("studio.artifacts.unsupportedEdit")}
      {pick && <Button data-testid="comment-dynamic" size="sm" variant="ghost" onClick={()=>host.commentAt(pick)}><MessageSquare/>{t("studio.artifacts.comment")}</Button>}</div>
  }
  const styles = row?.styles ?? {}
  const paint = global ? undefined : pick?.paint
  const action = (name: string) => (value: string) => change(selector, name, value)
  const px = (name: string, index: number, fallback: number) => Number.parseInt(styles[name] ?? paint?.[index] ?? "", 10) || fallback
  const fonts = model.api.fontOptions
  const custom = global && model.index.fields.length > 0
  return <div className="flex flex-col gap-2">
    {custom && !appearance && <div className="grid cv-page-parameters gap-x-6 gap-y-2">
      {model.index.fields.map(({ selector, field }) => {
        const value = changes.find(r => r.selector === selector)?.value ?? field.value
        const update = (v: string) => change(selector, "value", v)
        if (field.type==="checkbox") return <label key={selector} className="flex items-center justify-between gap-2">{field.label}<Switch aria-label={field.label} checked={value==="true"} onCheckedChange={v=>update(String(v))}/></label>
        if (field.type==="text") return <label key={selector}>{field.label}<Input value={value} maxLength={120} className="h-8" onChange={event=>update(event.target.value)} /></label>
        if (field.type==="select") return <div key={selector}>{field.label}<Select value={value} onValueChange={update}>
          <SelectTrigger aria-label={field.label} size="sm" className="w-full"><SelectValue/></SelectTrigger>
          <SelectContent>{field.options?.map(opt=><SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>)}</SelectContent>
        </Select></div>
        return field.type === "color" ? <Color key={selector} label={field.label} value={value} change={update} />
          : <Parameter key={selector} {...field} value={Number(value)} change={update} />
      })}
    </div>}
    {!global && pick?.inline && original!==undefined && host.canvas.current && createPortal(
      <Textarea data-testid="page-inline" aria-label={t("studio.artifacts.inlineHint")} autoFocus rows={1}
        defaultValue={original} maxLength={4000} className="absolute z-30 resize-none px-1 py-0 leading-tight shadow-md"
        style={{left:Math.max(0,Math.min(pick.rect.x,host.canvas.current.clientWidth-140)), top:Math.max(0,host.frameTop+pick.rect.y),
          width:Math.max(140,Math.min(pick.rect.width,host.canvas.current.clientWidth-pick.rect.x)),maxWidth:"100%",
          height:Math.max(38,pick.rect.height+8),fontSize:paint?.[2],fontWeight:paint?.[4]}}
        onFocus={e=>e.currentTarget.select()} onBlur={e=>{action("text")(e.target.value);host.endInline(pick)}}
        onKeyDown={e=>{e.stopPropagation()
          if(e.key==="Escape"){e.currentTarget.value=original;e.currentTarget.blur()}
          if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.blur()}
        }}/>,host.canvas.current)}
    {!global && original !== undefined && <div className="flex items-center gap-1"><Textarea aria-label={t("studio.artifacts.text")} data-testid="page-edit-text" maxLength={4000}
      value={original} rows={1} className="max-h-24 min-h-8 resize-none rounded-cv-panel border-transparent bg-[var(--ui-bg-muted)] px-2.5 py-1.5 text-platform-label [field-sizing:content]"
      onChange={event => action("text")(event.target.value)} />
      {target.node.sourceCodeLocation?.endTag && !target.node.attrs.some(a=>a.name==="data-cv-frame") &&
        ([["earlier","moveEarlier",ArrowUp],["later","moveLater",ArrowDown],["remove","removeElement",Trash2]] as const).map(([op,key,Icon])=>
          (op==="remove" || model.api.sibling(target,op)) ? <Button key={op} variant="ghost" size="icon"
            title={t(`studio.artifacts.${key}`)} aria-label={t(`studio.artifacts.${key}`)}
            onClick={()=>{if(edits.restructure(selector,op)) host.clearPick()}}><Icon/></Button> : null)}
      </div>}
    {!global && original === undefined && pick?.elementText && <p className="truncate text-[var(--ui-text-muted)]">{pick.elementText}</p>}
    {(!custom || appearance) && <div className="flex flex-wrap items-center gap-1.5">
      <Select value={styles["font-family"] ?? fonts[0]} onValueChange={action("font-family")}>
        <SelectTrigger size="sm" aria-label={t("studio.artifacts.font")} className="cv-page-font flex-1 border-transparent bg-[var(--ui-bg-muted)] px-2" presentation="caption"><SelectValue /></SelectTrigger>
        <SelectContent>{[t("studio.artifacts.typefaceDefault"), "System UI", "Georgia", "Monospace"].map((label, index) =>
          <SelectItem key={label} value={fonts[index]}>{label}</SelectItem>)}</SelectContent>
      </Select>
      <NumberField label={t("studio.artifacts.fontSize")} min={8} max={96} step={1} value={px("font-size",2,16)} change={n => action("font-size")(n + "px")}>
        <span aria-hidden className="text-xs tracking-tight">{t("studio.artifacts.sizeSample")}</span>
      </NumberField>
      {!global && <>
        <NumberField label={t("studio.artifacts.weight")} min={100} max={900} step={25} value={px("font-weight",4,400)} change={action("font-weight")}>
          <b aria-hidden>{t("studio.artifacts.weightSample")}</b>
        </NumberField>
        <NumberField label={t("studio.artifacts.padding")} min={0} max={64} step={1} value={px("padding",3,0)} change={n => action("padding")(n + "px")}>
          <svg aria-hidden width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"><rect x="1" y="1" width="14" height="14" rx="2"/><rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" stroke="none"/></svg>
        </NumberField>
      </>}
      {global ? <Color label={t("studio.artifacts.accent")} value={styles["--page-accent"] ?? getComputedStyle(document.documentElement).getPropertyValue("--ui-brand-accent").trim().match(/^#[0-9a-f]{6}$/iu)?.[0] ?? PAINTED_COLORS.pageAccentFallback} change={action("--page-accent")} /> :
        <span className="flex items-center">
          <Color compact ink label={t("studio.artifacts.textColor")} value={styles.color ?? toHex(paint?.[0], PAINTED_COLORS.pageTextFallback)} change={action("color")} />
          <Color compact label={t("studio.artifacts.background")} value={styles["background-color"] ?? toHex(paint?.[1], PAINTED_COLORS.pageBackgroundFallback)} change={action("background-color")} />
        </span>}
    </div>}
  </div>
}

const PROPERTY_ROWS = 400

/** Beside the page, like Claude's design panel: every text of the page to edit in place, the source, and the tweaks. */
function SidePanel({ panel, setPanel, edits, host }: { panel: "properties" | "code" | "tweaks"; setPanel: (panel: null | "properties" | "code" | "tweaks") => void; edits: Edits; host: Props }) {
  const tabs = [["properties", "studio.artifacts.properties"], ["code", "studio.artifacts.code"], ["tweaks", "studio.artifacts.adjust"]] as const
  const targets = panel === "properties" ? edits.model?.index.targets : undefined
  const texts = useMemo(() => {
    const rows: { selector: string; tagName: string; text: string }[] = []
    if (targets) for (const target of targets.values()) {
      if (!target.text?.trim()) continue
      rows.push({ selector: target.selector, tagName: target.node.tagName, text: target.text })
    }
    return rows
  }, [targets])
  // Every row is a text field, so a long page opens them in portions.
  const [shown, setShown] = useState(PROPERTY_ROWS)
  return <aside data-testid="page-side-panel" aria-label={t("studio.artifacts.sidePanel")}
    className="flex h-full w-72 min-w-0 flex-col border-s border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-platform-caption text-[var(--ui-text-primary)]">
    <div role="tablist" className="flex items-center gap-0.5 border-b border-[var(--ui-border-subtle)] p-1.5">
      {tabs.map(([id, key]) => <Button key={id} role="tab" variant="unstyled" size="unstyled" aria-selected={panel === id} data-testid={"page-panel-" + id}
        onClick={() => setPanel(id)}
        className="ui-hover-surface [--cv-surface-hover:transparent] h-7 rounded-cv-panel px-2 font-medium text-[var(--ui-text-muted)] aria-selected:bg-[var(--ui-bg-muted)] aria-selected:text-[var(--ui-text-primary)]">{t(key)}</Button>)}
      <Button size="icon" variant="ghost" className="ms-auto" aria-label={t("studio.core.close")} title={t("studio.core.close")} onClick={() => setPanel(null)}><X /></Button>
    </div>
    <div className="min-h-0 flex-1 overflow-auto p-2.5">
      {panel === "code" ? <pre data-testid="page-panel-source" dir="ltr" tabIndex={0} className="m-0 whitespace-pre-wrap font-mono text-platform-caption leading-relaxed [overflow-wrap:anywhere]">{host.source ?? host.doc.source}</pre>
        : panel === "tweaks" ? <Inspector host={host} edits={edits} pick={null} global appearance={false} />
        : !edits.model ? <p role="status">{t("studio.artifacts.loading")}</p>
        : texts.length === 0 ? <p className="text-[var(--ui-text-muted)]">{t("studio.artifacts.noTexts")}</p>
        : <div className="flex flex-col gap-2">{texts.slice(0, shown).map(target => {
          const value = edits.changes.find(row => row.selector === target.selector)?.text ?? target.text ?? ""
          return <label key={target.selector} className="flex flex-col gap-1">
            <span className="font-mono text-[var(--ui-text-muted)]">{target.tagName}</span>
            <Textarea data-testid="page-property" value={value} rows={1} maxLength={4000}
              className="max-h-32 min-h-8 resize-none rounded-cv-panel border-transparent bg-[var(--ui-bg-muted)] px-2 py-1.5 [field-sizing:content]"
              onChange={event => edits.change(target.selector, "text", event.target.value)} />
          </label>
        })}
          {texts.length > shown && <Button variant="ghost" size="sm" data-testid="page-property-more" onClick={() => setShown(count => count + PROPERTY_ROWS)}>{t("studio.core.showMore")}</Button>}
        </div>}
    </div>
  </aside>
}

type Props = PageEditPorts & {
  workspaceId: string; doc: PageDocument; control: RefObject<PageFrameControl | null>
  tool: PageTool; select: (tool: PageTool) => void; pick: PagePick | null; openCount: number
  endInline: (pick:PagePick)=>void; clearPick: ()=>void; commentAt: (pick:PagePick)=>void
  canvas: RefObject<HTMLDivElement | null>; frameTop: number
  region: boolean; toggleRegion: () => void; children?: ReactNode; share?: () => Promise<boolean>
  /** Where the side panel (Properties, Code, Tweaks) is drawn, beside the page; and the page's source on screen. */
  side?: RefObject<HTMLDivElement | null>; source?: string
  /** The main chat composer takes picked elements (the page is open beside a conversation). */
  canPoint?: boolean
  /** What happened to the last element picked with "point", said where the person looks. */
  pointNotice?: string | null
}
export function CodevalancheStudioPageEditor(props: Props) {
  const { tool, select, openCount, region, toggleRegion, share } = props
  const [inspector, setInspector] = useState<"controls" | "appearance">("controls")
  const appearance = inspector === "appearance"
  const [panel, setPanel] = useState<"properties" | "code" | "tweaks" | null>(null)
  const active = tool === "edit" || tool === "adjust"
  const discover = props.doc.source.includes("data-cv-board")
  const edits = useCodevalanchePageEdits({ ...props, active: active || discover || panel === "properties" || panel === "tweaks" })
  const board = edits.model?.index.board
  const [delivery, setDelivery] = useState<"ready"|"pending"|"sent"|"failed">("ready")
  async function submit() {
    if (!share || delivery === "pending") return
    setDelivery("pending")
    try { setDelivery(await share() ? "sent" : "failed") } catch { setDelivery("failed") }
  }
  const reviewing = edits.dirty || edits.undo || edits.redo
  const canStyle = tool === "adjust" && !!edits.model?.index.fields.length
  const nextInspector = appearance ? "controls" : "appearance"
  const appearanceLabel = t(`studio.artifacts.${nextInspector}`)
  return <div data-testid="page-editor" className="@container order-last flex cv-page-editor shrink-0 flex-col overflow-y-auto border-t border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-platform-caption text-[var(--ui-text-primary)]">
    <div className="order-last sticky bottom-0 z-10 flex min-h-11 flex-wrap items-center justify-between gap-1 bg-[var(--ui-bg-surface)] px-2 py-1.5">
      <div className="flex min-w-0 items-center gap-0.5" role="group" aria-label={t("studio.artifacts.view")}>
        {tools.map(([name, Icon]) => {
          if (name === "arrange" && !board) return null
          if (name === "point" && !props.canPoint) return null
          const label = t(`studio.artifacts.${name}`)
          const selected = tool === name
          return <Button key={name} variant="unstyled" size="unstyled" title={label} aria-label={label} aria-pressed={selected}
            data-testid={name === "comment" ? "page-comment-toggle" : "page-tool-" + name}
            onClick={() => { setInspector("controls"); select(selected ? "interact" : name) }}
            className="ui-hover-surface inline-flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-cv-panel px-2 font-medium text-[var(--ui-text-muted)] aria-pressed:bg-[var(--ui-bg-muted)] aria-pressed:text-[var(--ui-text-primary)] motion-safe:transition-colors">
            <Icon aria-hidden className="size-4 shrink-0" />
            {name !== "interact" && <span className={`cv-page-tool-label truncate ${reviewing || canStyle || tool === "comment" || (board && tool !== "interact") || share ? selected ? "hidden @[410px]:inline" : "hidden @[680px]:inline" : selected ? "inline" : board ? "hidden @[510px]:inline" : "hidden @[420px]:inline"}`}>{label}</span>}
            {name === "comment" && openCount > 0 && <span className="cv-page-count font-semibold tabular-nums text-[var(--ui-brand-accent)]">{openCount}</span>}
          </Button>
        })}
      </div>
      {props.side && <Button variant="unstyled" size="unstyled" data-testid="page-panel-toggle" aria-pressed={!!panel}
        aria-label={t("studio.artifacts.sidePanel")} title={t("studio.artifacts.sidePanel")} onClick={() => setPanel(open => open ? null : "properties")}
        className="ui-hover-surface inline-flex h-8 min-w-8 items-center justify-center rounded-cv-panel px-2 text-[var(--ui-text-muted)] aria-pressed:bg-[var(--ui-bg-muted)] aria-pressed:text-[var(--ui-text-primary)]">
        <PanelRight aria-hidden className="size-4" />
      </Button>}
      {canStyle && <Button variant="unstyled" size="unstyled" aria-label={appearanceLabel} title={appearanceLabel} data-testid="page-appearance"
        className="ui-hover-surface flex h-8 items-center gap-1 rounded-cv-panel px-2 text-[var(--ui-text-muted)]" onClick={() => setInspector(nextInspector)}>
        <Palette aria-hidden className="size-4" /><span className={reviewing ? "hidden @[560px]:inline" : "hidden @[380px]:inline"}>{appearanceLabel}</span>
      </Button>}
      {tool === "comment" && <div className="ms-auto flex items-center gap-0.5">
        <Button size="unstyled" variant="unstyled" data-testid="page-region-toggle" aria-pressed={region} title={t("studio.artifacts.region")} aria-label={t("studio.artifacts.region")} onClick={toggleRegion}
          className="ui-hover-surface inline-flex h-8 items-center gap-1.5 rounded-cv-panel px-2 font-medium text-[var(--ui-text-muted)] aria-pressed:bg-[var(--ui-bg-muted)] aria-pressed:text-[var(--ui-text-primary)]">
          <Crosshair aria-hidden className="size-4" /><span className="hidden @[460px]:inline">{t("studio.artifacts.area")}</span>
        </Button>
        {props.children}
      </div>}
      {reviewing ? <div className="ms-auto flex items-center gap-0.5">
        {edits.saving ? <span role="status">{t("studio.artifacts.loading")}</span> : <>
          {edits.undo && <Button size="icon" variant="ghost" title={t("studio.artifacts.undoEdit")} aria-label={t("studio.artifacts.undoEdit")} onClick={() => edits.move(true)}><RotateCcw /></Button>}
          {edits.redo && <Button size="icon" variant="ghost" title={t("studio.artifacts.redoEdit")} aria-label={t("studio.artifacts.redoEdit")} onClick={() => edits.move(false)}><RotateCw /></Button>}
          <Button size="icon" variant="ghost" aria-label={t("studio.artifacts.discardEdits")} title={t("studio.artifacts.discardEdits")} onClick={() => void edits.discard()}><X /></Button>
          {edits.dirty && edits.error && <Button size="icon" variant="ghost" aria-label={t("studio.artifacts.copyEdits")} title={t("studio.artifacts.copyEdits")} onClick={() => void edits.save(true)}>{edits.copied ? <Check /> : <Copy />}</Button>}
          {edits.dirty && edits.error !== "studio.artifacts.conflict" && edits.error !== "studio.artifacts.draftConflict" && <Button size="icon" variant="ghost"
            aria-label={t("studio.artifacts.saveVersion")} title={t(edits.synced ? "studio.artifacts.autosaved" : "studio.artifacts.autosaving")} onClick={() => void edits.save()}>
            <Check aria-hidden className={edits.synced ? "size-4" : "size-4 opacity-40"} />
          </Button>}
        </>}
      </div> : share && (delivery === "ready" || delivery === "failed") ?
        <Button variant="ghost" size="sm" aria-label={t("studio.artifacts.shareEdits")} title={t("studio.artifacts.shareEdits")} onClick={() => void submit()}>
          <Send /><span className="hidden @[490px]:inline">{t("studio.artifacts.shareEdits")}</span>
        </Button> : null}
    </div>
    {tool === "arrange" && board && props.canvas.current && props.control.current &&
      <CodevalancheStudioPageBoard board={board} edits={edits} canvas={props.canvas.current} control={props.control.current}
        top={props.frameTop} exit={() => select("interact")} />}
    {active && <div className="px-3 pt-3 pb-1"><Inspector host={props} edits={edits} pick={props.pick} global={tool === "adjust"} appearance={appearance} /></div>}
    {tool === "point" && <p role="status" data-testid="page-point-hint" className="px-3 pt-2.5 text-[var(--ui-text-muted)]">
      {props.pointNotice || t("studio.artifacts.pointHint")}
    </p>}
    {tool === "comment" && <p role="status" className="px-3 pt-2.5 text-[var(--ui-text-muted)]">
      {region ? t("studio.artifacts.regionHint") : t("studio.artifacts.commentHint")}
      <span className="sr-only">{t("studio.artifacts.commentKeyboardHint")}</span>
    </p>}
    {panel && props.side?.current && createPortal(<SidePanel panel={panel} setPanel={setPanel} edits={edits} host={props} />, props.side.current)}
    {edits.error && <Banner tone="warning">{t(edits.error)}</Banner>}
    {delivery === "failed" && <Banner tone="warning">{t("studio.artifacts.sendRefused")}</Banner>}
  </div>
}
