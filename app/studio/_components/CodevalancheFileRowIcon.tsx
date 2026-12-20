import { File, FileArchive, FileCode, FileCog, FileImage, FileJson, FileText, FileVideo, Palette } from "@/components/ui/icons"
import { getFileIconIdentity, type FileIconKind } from "@/lib/ui/file-icon-identity"
import { FILE_ROW_ICON_CLASS } from "@/lib/ui/file-row-styles"

/** Existing changed-files glyphs, shared by the card and its browsing tree. */
const FILE_ICON_BY_KIND: Record<FileIconKind, typeof FileCode> = {
  code: FileCode,
  markup: FileCode,
  style: Palette,
  data: FileJson,
  doc: FileText,
  image: FileImage,
  media: FileVideo,
  archive: FileArchive,
  config: FileCog,
  unknown: File,
}

/** Decorative: the adjacent path owns the accessible name. */
export function CodevalancheFileRowIcon(input: { path: string }) {
  const identity = getFileIconIdentity(input.path)
  const Icon = FILE_ICON_BY_KIND[identity.kind]
  return <Icon aria-hidden="true" data-file-icon-id={identity.id} className={`${FILE_ROW_ICON_CLASS.compact} text-[var(--cv-fg-muted)]`} />
}
