import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

const PLACEHOLDER_CLIPBOARD_IMAGE_MAX_BYTES = 512
const CLIPBOARD_FALLBACK_IMAGE_MIN_BYTES = 4 * 1024
const CLIPBOARD_FALLBACK_IMAGE_MIN_EDGE_PX = 256

export function extractClipboardAttachmentFiles(clipboardData: DataTransfer) {
  const files = Array.from(clipboardData.files)
  const seen = new Set(files.map(getClipboardFileSignature))
  for (const item of Array.from(clipboardData.items)) {
    if (item.kind !== "file") {
      continue
    }
    const file = item.getAsFile()
    if (!file) {
      continue
    }
    const signature = getClipboardFileSignature(file)
    if (!seen.has(signature)) {
      seen.add(signature)
      files.push(file)
    }
  }
  return files
}

export async function normalizeClipboardAttachmentFiles(files: File[]) {
  if (!files.some(isLikelyPlaceholderClipboardImage)) {
    return files
  }

  const clipboardFiles = await readNavigatorClipboardImageFiles()
  const usefulClipboardFiles = await filterUsefulClipboardFallbackImages(clipboardFiles)
  if (usefulClipboardFiles.length === 0) {
    return files
  }

  return mergeClipboardFiles(
    files.filter((file) => !isLikelyPlaceholderClipboardImage(file)),
    usefulClipboardFiles,
  )
}

export async function readNavigatorClipboardImageFiles() {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.read !== "function"
  ) {
    return []
  }

  const files: File[] = []
  const clipboardItems = await navigator.clipboard.read()
  for (const item of clipboardItems) {
    const imageTypes = item.types.filter((type) => type.startsWith("image/"))
    for (const type of imageTypes) {
      const blob = await item.getType(type)
      if (blob.size === 0) {
        continue
      }
      files.push(new File([blob], getDefaultClipboardImageFileName(type), {
        type,
        lastModified: Date.now(),
      }))
    }
  }
  return files
}

export function mergeClipboardFiles(primaryFiles: File[], secondaryFiles: File[]) {
  const files = [...primaryFiles]
  const seen = new Set(files.map(getClipboardFileSignature))
  for (const file of secondaryFiles) {
    const signature = getClipboardFileSignature(file)
    if (!seen.has(signature)) {
      seen.add(signature)
      files.push(file)
    }
  }
  return files
}

export async function filterUsefulClipboardFallbackImages(files: File[]) {
  const usefulFiles: File[] = []
  for (const file of files) {
    if (await isUsefulClipboardFallbackImage(file)) {
      usefulFiles.push(file)
    }
  }
  return usefulFiles
}

async function isUsefulClipboardFallbackImage(file: File) {
  if (!file.type.startsWith("image/") || isLikelyPlaceholderClipboardImage(file)) {
    return false
  }
  if (file.size >= CLIPBOARD_FALLBACK_IMAGE_MIN_BYTES) {
    return true
  }

  const dimensions = await readImageDimensions(file).catch(() => null)
  if (!dimensions) {
    return false
  }
  return Math.max(dimensions.width, dimensions.height) >= CLIPBOARD_FALLBACK_IMAGE_MIN_EDGE_PX
}

function readImageDimensions(file: File) {
  return new Promise<{ width: number; height: number }>((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve({
        width: image.naturalWidth || image.width,
        height: image.naturalHeight || image.height,
      })
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error(studioT("studio.attachment.clipboardDecodeFailed")))
    }
    image.src = url
  })
}

function isLikelyPlaceholderClipboardImage(file: File) {
  return file.type.startsWith("image/") && file.size > 0 && file.size <= PLACEHOLDER_CLIPBOARD_IMAGE_MAX_BYTES
}

function getDefaultClipboardImageFileName(mimeType: string) {
  if (mimeType === "image/jpeg") {
    return "clipboard.jpg"
  }
  if (mimeType === "image/webp") {
    return "clipboard.webp"
  }
  return "clipboard.png"
}

function getClipboardFileSignature(file: File) {
  if (file.type.startsWith("image/")) {
    return `image:${file.type}:${file.size}`
  }
  return `${file.name}:${file.type}:${file.size}`
}
