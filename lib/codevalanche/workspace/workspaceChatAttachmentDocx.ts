import { inflateRawSync } from "node:zlib"

export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_EXPANDED_XML_BYTES =
  10 * 1024 * 1024
export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_TEXT_BYTES =
  10 * 1024 * 1024

export class CodevalancheWorkspaceDocxAttachmentError extends Error {
  readonly kind: "invalid" | "expansion_limit"
  constructor(kind: "invalid" | "expansion_limit") {
    super(kind)
    this.kind = kind
    this.name = "CodevalancheWorkspaceDocxAttachmentError"
  }
}

export function isDocxMimeType(mimeType: string) {
  return mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
}

export function extractCodevalancheWorkspaceDocxText(contentBase64: string) {
  try {
    const archive = Buffer.from(contentBase64, "base64")
    const documentXmlBuffer = readZipEntry(archive, "word/document.xml")
    if (!documentXmlBuffer) throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
    if (documentXmlBuffer.byteLength > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_EXPANDED_XML_BYTES) {
      throw new CodevalancheWorkspaceDocxAttachmentError("expansion_limit")
    }
    const text = extractWordDocumentText(documentXmlBuffer.toString("utf8"))
    if (!text.trim()) throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
    if (Buffer.byteLength(text, "utf8") > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_TEXT_BYTES) {
      throw new CodevalancheWorkspaceDocxAttachmentError("expansion_limit")
    }
    return text
  } catch (error) {
    if (error instanceof CodevalancheWorkspaceDocxAttachmentError) throw error
    throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
  }
}

function readZipEntry(archive: Buffer, targetPath: string) {
  const eocdOffset = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocdOffset < 0 || eocdOffset + 22 > archive.length) {
    throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
  }
  const centralDirectorySize = archive.readUInt32LE(eocdOffset + 12)
  const centralDirectoryOffset = archive.readUInt32LE(eocdOffset + 16)
  let cursor = centralDirectoryOffset
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize

  while (cursor + 46 <= centralDirectoryEnd && cursor + 46 <= archive.length) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) {
      throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
    }
    const compressionMethod = archive.readUInt16LE(cursor + 10)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const fileNameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localHeaderOffset = archive.readUInt32LE(cursor + 42)
    const fileName = archive
      .subarray(cursor + 46, cursor + 46 + fileNameLength)
      .toString("utf8")
      .replace(/\\/g, "/")

    if (fileName === targetPath) {
      return readZipLocalFileData({
        archive,
        compressedSize,
        compressionMethod,
        localHeaderOffset,
        uncompressedSize,
      })
    }
    cursor += 46 + fileNameLength + extraLength + commentLength
  }
  return null
}

function readZipLocalFileData(input: {
  archive: Buffer
  compressedSize: number
  compressionMethod: number
  localHeaderOffset: number
  uncompressedSize: number
}) {
  const { archive, compressedSize, compressionMethod, localHeaderOffset, uncompressedSize } = input
  if (uncompressedSize > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_EXPANDED_XML_BYTES) {
    throw new CodevalancheWorkspaceDocxAttachmentError("expansion_limit")
  }
  if (localHeaderOffset + 30 > archive.length || archive.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
    throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
  }
  const fileNameLength = archive.readUInt16LE(localHeaderOffset + 26)
  const extraLength = archive.readUInt16LE(localHeaderOffset + 28)
  const dataOffset = localHeaderOffset + 30 + fileNameLength + extraLength
  if (dataOffset + compressedSize > archive.length) {
    throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
  }
  const compressed = archive.subarray(dataOffset, dataOffset + compressedSize)
  if (compressionMethod === 0) {
    if (compressed.byteLength > CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_EXPANDED_XML_BYTES) {
      throw new CodevalancheWorkspaceDocxAttachmentError("expansion_limit")
    }
    return compressed
  }
  if (compressionMethod === 8) {
    try {
      return inflateRawSync(compressed, {
        maxOutputLength: CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_EXPANDED_XML_BYTES,
      })
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE" ||
        /maxOutputLength|larger than/i.test(error instanceof Error ? error.message : String(error))
      ) {
        throw new CodevalancheWorkspaceDocxAttachmentError("expansion_limit")
      }
      throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
    }
  }
  throw new CodevalancheWorkspaceDocxAttachmentError("invalid")
}

function extractWordDocumentText(documentXml: string) {
  const chunks: string[] = []
  const tokenPattern = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<\/w:p>/g
  let match: RegExpExecArray | null
  while ((match = tokenPattern.exec(documentXml)) !== null) {
    if (match[1] !== undefined) chunks.push(decodeXmlEntities(match[1]))
    else if (match[0].startsWith("<w:tab")) chunks.push("\t")
    else chunks.push("\n")
  }
  return chunks
    .join("")
    .split(/\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function decodeXmlEntities(value: string) {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_match, codepoint: string) => String.fromCodePoint(Number(codepoint)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, codepoint: string) =>
      String.fromCodePoint(Number.parseInt(codepoint, 16))
    )
}
