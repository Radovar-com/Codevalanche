const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const

const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCUMENT_MIME_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/svg+xml",
  "application/svg+xml",
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "application/markdown",
  "application/json",
] as const

export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES = [
  ...CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_IMAGE_MIME_TYPES,
  ...CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCUMENT_MIME_TYPES,
] as const

/**
 * Accepted file extensions per stored MIME type. The first entry is the
 * canonical extension used when a stored file name has none. A stored file
 * name whose extension conflicts with its verified MIME type is rejected
 * rather than silently renamed or re-typed.
 */
export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS: Readonly<
  Record<string, readonly string[]>
> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
  "application/pdf": ["pdf"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
  "image/svg+xml": ["svg"],
  "application/svg+xml": ["svg"],
  // Code/data files travel as text/plain with their real names preserved;
  // this extension set mirrors STUDIO_CHAT_ATTACHMENT_EXTENSION_MIME_TYPES.
  "text/plain": [
    "txt",
    "yaml",
    "yml",
    "xml",
    "csv",
    "log",
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "css",
    "html",
    "sql",
    "toml",
  ],
  "text/markdown": ["md", "markdown"],
  "text/x-markdown": ["md", "markdown"],
  "application/markdown": ["md", "markdown"],
  "application/json": ["json"],
}

/**
 * Leading byte segments every stored file of a given MIME type must carry.
 * Only formats with a defined signature appear here: text formats (Markdown,
 * JSON, plain text, SVG) have none, and are held to their name and declared
 * type alone rather than to a guess about their contents.
 */
export const CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_SIGNATURES: Readonly<
  Record<string, readonly (readonly { offset: number; bytes: readonly number[] }[])[]>
> = {
  "image/png": [[{ offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }]],
  "image/jpeg": [[{ offset: 0, bytes: [0xff, 0xd8, 0xff] }]],
  "image/webp": [[
    { offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] },
    { offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] },
  ]],
  "application/pdf": [[{ offset: 0, bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] }]],
  // DOCX is a ZIP container: local file header, or the empty/spanned markers a
  // producer may legitimately emit.
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [
    [{ offset: 0, bytes: [0x50, 0x4b, 0x03, 0x04] }],
    [{ offset: 0, bytes: [0x50, 0x4b, 0x05, 0x06] }],
    [{ offset: 0, bytes: [0x50, 0x4b, 0x07, 0x08] }],
  ],
}

/** SVG is markup, so it travels as a document even though its type says image. */
export function resolveCodevalancheWorkspaceChatAttachmentKind(mimeType: string): "image" | "document" {
  if (mimeType.includes("svg")) {
    return "document"
  }
  return mimeType.startsWith("image/") ? "image" : "document"
}
