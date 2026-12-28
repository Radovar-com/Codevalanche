import type { CodevalanchePlainTextKey } from "./codevalancheEnglishTexts.ts"
import {
  CODEVALANCHE_DEFAULT_UI_LOCALE, isCodevalancheUiLocaleTag, resolveCodevalancheFormattingLocale,
  type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"
import { matchCodevalancheSystemLocale } from "./codevalancheSystemLocaleMatch.ts"
import { readMixText } from "./codevalancheMixLocale.ts"

export type MixUiWords = {
  (key: MixUiKey): string
  readonly formatLocale: string
}

// Separate keys preserve context (e.g. audio Play vs. video Play) even if
// two controls currently reuse the same Studio translation.
const mixUiShared = {
  "mix.name": "studio.video.name",
  "mix.captions.overLimit": "studio.projects.configuration.instructionsOver",
  "mix.editor.discard": "studio.git.discard",
  "mix.layers.title": "studio.mix.record.title",
  "mix.layers.speed": "studio.control.speed",
  "mix.layers.size": "studio.previewAnnotation.popover.size",
  "mix.layers.normal": "settings.voice.speedNormal",
  "mix.layers.edit": "common.edit",
  "mix.layers.hide": "studio.core.computerUseHide",
  "mix.layers.show": "studio.core.computerUseShow",
  "mix.layers.copy": "studio.artifacts.duplicateFrame",
  "mix.layers.preview": "studio.artifacts.preview",
  "mix.timeline.zoomIn": "studio.artifacts.zoomIn",
  "mix.timeline.zoomOut": "studio.artifacts.zoomOut",
  "mix.pieces.files": "studio.panes.files",
  "mix.pieces.processing": "studio.mix.record.processing",
  "mix.pieces.add": "studio.core.addPhotosFiles",
  "mix.pieces.choose": "studio.mix.record.chooseFormat",
  "mix.pieces.up": "studio.artifacts.moveEarlier",
  "mix.pieces.down": "studio.artifacts.moveLater",
  "mix.pieces.remove": "common.remove",
  "mix.pieces.edit": "studio.mix.record.editVideo",
  "mix.batch.unreadable": "studio.composer.attachment.typeNotSupported",
  "mix.assistant.request": "studio.recipes.text",
  "mix.audio.clearSelection": "archive.list.clearSelection",
  "mix.audio.play": "studio.message.player.play",
  "mix.audio.redo": "studio.turnJournal.redo",
  "mix.audio.undo": "studio.decisions.undo",
  "mix.audio.volume": "studio.message.player.volume",
  "mix.audio.zoomIn": "studio.artifacts.zoomIn",
  "mix.audio.zoomOut": "studio.artifacts.zoomOut",
  "mix.captions.saveChanges": "studio.remaining.saveChanges",
  "mix.captions.start": "studio.coordinator.startPlan.start",
  "mix.editor.close": "common.close",
  "mix.editor.localWorkspace": "studio.mix.result.workspace",
  "mix.export.createMp4": "studio.mix.result.create",
  "mix.export.localExport": "studio.mix.result.localExport",
  "mix.monitor.pause": "studio.message.player.pause",
  "mix.monitor.play": "studio.message.player.play",
  "mix.monitor.timelinePosition": "studio.mix.result.position",
  "mix.post.background": "studio.artifacts.background",
  "mix.post.focusOnCursor": "studio.mix.result.focus",
  "mix.post.localAi": "settings.feedback.categories.localAi.label",
  "mix.recent.cancel": "common.cancel",
  "mix.recent.delete": "studio.core.delete",
  "mix.recent.name": "studio.core.projectName",
  "mix.recent.rename": "studio.artifacts.renameFrame",
  "mix.recent.retry": "common.retry",
  "mix.result.activeWord": "studio.mix.result.activeWord",
  "mix.result.compare": "studio.artifacts.compareFrames",
  "mix.result.duration": "studio.mix.result.duration",
  "mix.result.fullFrame": "studio.mix.result.fullFrame",
  "mix.result.noPhrases": "studio.mix.result.empty",
  "mix.result.timeSaved": "studio.mix.result.timeSaved",
  "mix.result.waiting": "studio.mix.result.waiting",
  "mix.timeline.heading": "studio.core.timeline",
  "mix.track.mute": "studio.message.player.mute",
  "mix.track.unmute": "studio.message.player.unmute",
  "mix.workbench.history": "studio.git.changes.tabHistory",
  "mix.workbench.restore": "studio.panes.restore",
  "mix.workbench.current": "studio.modelPicker.carbon.current",
  "mix.workbench.agent": "studio.transfer.agent",
  "mix.workbench.back": "common.back",
  "mix.workbench.export": "studio.recipes.export",
  "mix.workbench.noChanges": "studio.changes.fileType.noop",
  "mix.workbench.save": "common.save",
  "mix.workbench.saving": "studio.controls.editor.saving",
  "mix.workbench.sound": "settings.surface.sound",
  "mix.workbench.text": "studio.artifacts.text",
  "mix.workbench.undone": "studio.turnJournal.undone",
} as const satisfies Record<string, CodevalanchePlainTextKey>

type MixOnlyKey<T> = T extends `studio.mix.${infer K}` ? `mix.${K}` : never
type MixUiKey = keyof typeof mixUiShared | MixOnlyKey<CodevalanchePlainTextKey>

const aliases: Partial<Record<MixUiKey, CodevalanchePlainTextKey>> = mixUiShared
const readers = new Map<CodevalancheUiLocaleTag, MixUiWords>()

// Loaded with the editor. Do not import the full registry or its JSON loaders
// here. Consult the current Studio bundle on each read, including late loads.
export function mixUiWords(locale: string): MixUiWords {
  const tag = isCodevalancheUiLocaleTag(locale) ? locale
    : matchCodevalancheSystemLocale(locale)?.tag ?? CODEVALANCHE_DEFAULT_UI_LOCALE
  const cached = readers.get(tag)
  if (cached) return cached

  function read(key: MixUiKey): string {
    return readMixText(tag, aliases[key] ?? `studio.${key}` as CodevalanchePlainTextKey)
  }

  const words = Object.assign(read, { formatLocale: resolveCodevalancheFormattingLocale(tag) })
  readers.set(tag, words)
  return words
}
