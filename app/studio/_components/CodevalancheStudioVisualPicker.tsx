"use client"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { BusyIndicator } from "@/components/ui/screen-states"
import { ImagePlus } from '@/components/ui/icons'
import { RadioCards } from '@/components/ui/radio-cards'
import { Banner } from '@/components/ui/banner'
import { CodevalancheStudioError } from './codevalancheStudioErrors.ts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { translateCodevalancheStudio as t } from '@/lib/localization/codevalancheStudioLocalization'
import { AsciiCanvas, useAsciiReducedMotion } from '@/components/ui/ascii-canvas'
import {
  STUDIO_COVER_PRESETS,
  STUDIO_PRO_ASCII_VARIANTS,
  STUDIO_VISUAL_MOTIONS,
  findStudioCoverPreset,
  resolveConversationBackdrop,
  type StudioVisual,
  type StudioVisualMotion,
} from './codevalancheStudioVisualAppearance.ts'
import {
  readVisualAppearance,
  readVisualAppearanceServer,
  subscribeVisualAppearance,
  visualConversationKey,
  writeVisualAppearance,
} from './codevalancheStudioVisualAppearanceStore.ts'
import { ProAsciiCanvas } from './ProAsciiCanvas'
import { Input } from "@/components/ui/input"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

function useVisualAppearance() {
  return useSyncExternalStore(subscribeVisualAppearance, readVisualAppearance, readVisualAppearanceServer)
}

function visualImageUrl(workspaceId: string, id: string) {
  return `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/chat-attachments/generated", workspaceId)}?id=${id}`
}

export function VisualBackdrop({ visual, workspaceId, cover = false, live = !cover }: {
  visual: StudioVisual | null | undefined
  workspaceId: string
  cover?: boolean
  live?: boolean
}) {
  if (!visual || visual.kind === 'none') return null
  if (visual.kind === 'preset') {
    const preset = findStudioCoverPreset(visual.id)
    if (!preset) return null
    const style: CSSProperties = {
      backgroundImage: `url("${preset.src}")`,
      backgroundPosition: `${preset.focalX}% ${preset.focalY}%`,
    }
    return <span aria-hidden="true" className={`cv-visual-backdrop${cover ? ' cv-visual-backdrop--cover cv-visual-backdrop--rich' : ''}`} style={style} />
  }
  if (visual.kind === 'pro-ascii') {
    return (
      <span aria-hidden="true" className={`cv-visual-backdrop${cover ? ' cv-visual-backdrop--cover cv-visual-backdrop--rich' : ''}`}>
        <ProAsciiCanvas variant={visual.variant} animated={live} />
      </span>
    )
  }
  if (visual.kind === 'motion') return <MotionBackdrop variant={visual.variant} cover={cover} live={live} />
  const style: CSSProperties = { backgroundImage: `url("${visualImageUrl(workspaceId, visual.id)}")` }
  return <span aria-hidden="true" className={`cv-visual-backdrop${cover ? ' cv-visual-backdrop--cover cv-visual-backdrop--rich' : ''}`} style={style} />
}

/** Legacy ASCII canvas backdrop for conversation backgrounds. */
function MotionBackdrop({ variant, cover, live }: { variant: StudioVisualMotion; cover: boolean; live: boolean }) {
  const reducedMotion = useAsciiReducedMotion()
  return (
    <span aria-hidden="true" className={`cv-visual-backdrop${cover ? ' cv-visual-backdrop--cover' : ''}`}>
      <AsciiCanvas variant={variant} animated={live} reducedMotion={reducedMotion} quietZone={false} />
    </span>
  )
}

export function ProjectCover({ workspaceId, live = true }: { workspaceId: string; live?: boolean }) {
  const visuals = useVisualAppearance()
  return <VisualBackdrop workspaceId={workspaceId} visual={visuals.covers[workspaceId]} cover live={live} />
}

export function ConversationBackdrop({ workspaceId, conversationId }: { workspaceId: string; conversationId: string }) {
  "use memo"
  const visuals = useVisualAppearance()
  return <VisualBackdrop workspaceId={workspaceId} visual={resolveConversationBackdrop(visuals.projects[workspaceId], visuals.conversations[visualConversationKey(workspaceId, conversationId)])} />
}

type Group = 'covers' | 'projects' | 'conversations'

export function VisualPicker({ open, onOpenChange, workspaceId, conversationId, group, canInherit = false }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  conversationId?: string
  group: Group
  canInherit?: boolean
}) {
  const appearances = useVisualAppearance()
  const key = group === 'conversations' ? visualConversationKey(workspaceId, conversationId ?? '') : workspaceId
  const saved = appearances[group][key]
  const [selected, setSelected] = useState<StudioVisual | null>(saved ?? null)
  const [uploadPhase, setUploadPhase] = useState<'idle' | 'uploading' | 'failed'>('idle')
  const uploading = uploadPhase === 'uploading'
  const fileRef = useRef<HTMLInputElement>(null)
  const activeUpload = useRef<AbortController | null>(null)
  const cancelUpload = useCallback(() => {
    const previous = activeUpload.current
    activeUpload.current = null
    previous?.abort()
  }, [])
  useEffect(() => {
    if (open) { setSelected(saved ?? null); setUploadPhase('idle') }
    return cancelUpload
  }, [open, saved, key, group, cancelUpload])
  const title = t(group === 'covers' ? 'studio.visual.projectCover' : 'studio.visual.conversationBackground')

  function changeOpen(nextOpen: boolean) {
    if (!nextOpen) {
      cancelUpload()
      setUploadPhase('idle')
    }
    onOpenChange(nextOpen)
  }

  async function upload(file: File | undefined) {
    if (!file || activeUpload.current) return
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5_000_000) { setUploadPhase('failed'); return }
    const controller = new AbortController()
    activeUpload.current = controller
    setUploadPhase('uploading')
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/chat-attachments/generated", workspaceId), { method: 'POST', headers: { 'Content-Type': file.type }, body: file, signal: controller.signal })
      const result = await response.json() as { ok?: boolean; id?: string }
      if (!response.ok || !result.ok || !result.id) throw new CodevalancheStudioError('upload')
      if (activeUpload.current !== controller) return
      setSelected({ kind: 'image', id: result.id })
      setUploadPhase('idle')
    } catch {
      if (activeUpload.current === controller) setUploadPhase('failed')
    } finally {
      if (activeUpload.current === controller) activeUpload.current = null
    }
  }

  const isCoverPicker = group === 'covers'
  const choices: { value: StudioVisual | null; label: string; body?: string }[] = [
    ...(canInherit ? [{ value: null, label: t('studio.visual.inherit') }] : []),
    { value: { kind: 'none' }, label: t('studio.visual.none') },
    ...(isCoverPicker
      ? [
          ...STUDIO_COVER_PRESETS.map(preset => ({ value: { kind: 'preset' as const, id: preset.id }, label: preset.label, body: t(`studio.notice.cover.${preset.id}`) })),
          ...STUDIO_PRO_ASCII_VARIANTS.map(ascii => ({ value: { kind: 'pro-ascii' as const, variant: ascii.id }, label: ascii.label, body: t(`studio.notice.cover.${ascii.id}`) })),
        ]
      : [
          ...STUDIO_PRO_ASCII_VARIANTS.map(ascii => ({ value: { kind: 'pro-ascii' as const, variant: ascii.id }, label: ascii.label, body: t(`studio.notice.cover.${ascii.id}`) })),
          ...STUDIO_VISUAL_MOTIONS.map(variant => ({ value: { kind: 'motion' as const, variant }, label: t(`studio.gallery.ascii.${variant}Title`), body: t(`studio.gallery.ascii.${variant}Body`) })),
        ]),
    ...(selected?.kind === 'image' ? [{ value: selected, label: t('studio.visual.upload') }] : []),
  ]

  const inherited = canInherit ? appearances.projects[workspaceId] : null
  const current = choices.find(choice => JSON.stringify(choice.value) === JSON.stringify(selected)) ?? choices.find(choice => choice.value?.kind === 'none')
  const previewVisual = selected ?? inherited
  const isRichPreview = isCoverPicker && !!previewVisual && previewVisual.kind !== 'none'

  function save() {
    if (activeUpload.current) return
    if (!writeVisualAppearance(group, key, selected)) setUploadPhase('failed')
    else changeOpen(false)
  }

  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogContent className={isCoverPicker ? 'max-h-[calc(100dvh-2rem)] gap-3 overflow-y-auto p-4' : 'sm:max-w-2xl'}>
    <DialogHeader>
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription className={isCoverPicker ? 'sr-only' : undefined}>
        {t(isCoverPicker ? 'studio.visual.chooseCover' : 'studio.visual.chooseBackground')}
      </DialogDescription>
    </DialogHeader>
    <div data-slot="visual-preview" data-visual={previewVisual ? previewVisual.kind : 'none'} className={`relative isolate w-full overflow-hidden rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--codevalanche-studio-panel-bg)] ${isCoverPicker ? 'h-[clamp(88px,23dvh,148px)]' : 'aspect-[16/9]'}`}>
      <span aria-hidden="true" className="absolute inset-0" style={{ opacity: isCoverPicker ? 1 : .26 }}>
        <VisualBackdrop key={JSON.stringify(previewVisual ?? null)} workspaceId={workspaceId} visual={previewVisual} cover={isCoverPicker} live />
      </span>
      {isRichPreview ? <span aria-hidden="true" className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent" /> : null}
      <div className={`relative flex h-full flex-col justify-end gap-1 text-start ${isCoverPicker ? 'p-3' : 'p-4'}`}>
        <span className={`text-platform-label ${isRichPreview ? 'text-white' : 'text-[var(--cv-fg)]'}`}>{current?.label}</span>
        {current?.body ? <span className={`text-platform-caption ${isRichPreview ? 'text-white/80' : 'text-[var(--cv-fg-secondary)]'}`}>{current.body}</span> : null}
      </div>
    </div>
    <div className={isCoverPicker ? 'max-h-[min(208px,31dvh)] overflow-y-auto p-0.5' : 'max-h-[260px] overflow-y-auto pe-1'}>
      <RadioCards ariaLabel={title} className={isCoverPicker ? 'grid-cols-2 gap-2 sm:grid-cols-4 [&_[role=radio]]:p-2' : 'grid-cols-2 sm:grid-cols-4'}
        value={JSON.stringify(selected ?? (canInherit ? null : { kind: 'none' }))} onValueChange={value => {
        const choice = choices.find(candidate => JSON.stringify(candidate.value) === value)
        if (choice) { cancelUpload(); setSelected(choice.value); setUploadPhase('idle') }
      }} options={choices.map(choice => ({
        value: JSON.stringify(choice.value),
        label: choice.label,
        preview: <span className={`relative block overflow-hidden rounded-md bg-[var(--codevalanche-studio-panel-bg)] ${isCoverPicker ? 'mb-1 h-10' : 'h-14'}`}>
          <VisualBackdrop workspaceId={workspaceId} visual={choice.value ?? inherited} cover live={false} />
        </span>,
      }))} />
    </div>
    {uploadPhase === 'failed' ? <Banner tone="danger">{t('studio.visual.error')}</Banner> : null}
    <div className={isCoverPicker ? 'flex flex-wrap items-center justify-between gap-2' : 'contents'}>
      <div>
        <Input variant="bare" ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" onChange={event => { void upload(event.target.files?.[0]); event.target.value = '' }} />
        {uploading ? <BusyIndicator size="sm" showLabel label={t('studio.core.loading')} /> : <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}><ImagePlus className="size-[var(--cv-icon)]" />{t('studio.visual.upload')}</Button>}
      </div>
      <DialogFooter className={isCoverPicker ? 'ms-auto flex-row' : undefined}>
        <Button variant="outline" size={isCoverPicker ? 'sm' : undefined} onClick={() => changeOpen(false)}>{t('studio.core.cancel')}</Button>
        {!uploading ? <Button size={isCoverPicker ? 'sm' : undefined} onClick={save}>{t('studio.core.save')}</Button> : null}
      </DialogFooter>
    </div>
    </DialogContent>
  </Dialog>
}
