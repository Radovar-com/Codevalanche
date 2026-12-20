/** Local hrefs are data for the selected project's editor, never OS handlers. */
export function isStudioAssistantAbsoluteFileHref(href: string): boolean {
  return /^(?:\/?[a-z]:(?:[\\/]|%5c)|\\\\|%5c|file:|vscode(?:-insiders)?:)/iu.test(href) || (href.startsWith("/") && !href.startsWith("//") && !isStudioAssistantAppHref(href))
}

export function isStudioAssistantAppHref(href: string): boolean {
  return /^\/studio(?:[?#]|$)/u.test(href)
}

function normalizeAbsolutePath(value: string): string | null {
  const text = value.replace(/\\/gu, "/").replace(/^\/([a-z]:\/)/iu, "$1")
  const prefix = /^[a-z]:\//iu.test(text) ? text.slice(0, 3) : text.startsWith("//") ? "//" : text.startsWith("/") ? "/" : ""
  if (!prefix) return null
  const parts: string[] = []
  for (const part of text.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue
    if (part === "..") { if (!parts.length) return null; parts.pop() }
    else parts.push(part)
  }
  return prefix + parts.join("/")
}

/** Returns a project-relative path only after binding an absolute href to its root. */
export function resolveStudioAssistantAbsoluteFilePath(href: string, workspaceRoot: string | null | undefined): string | null {
  if (!workspaceRoot) return null
  let value = href.trim()
  // Markdown unescapes the first pair of UNC backslashes before URI encoding.
  // Restore that encoded single root; decode only once so literal %5C stays data.
  const markdownUncRoot = /^%5c(?!%5c)/iu.test(value)
  try {
    if (/^file:/iu.test(value)) {
      const url = new URL(value)
      value = url.host && url.host.toLowerCase() !== "localhost" ? `//${url.host}${url.pathname}` : url.pathname
    } else if (/^vscode(?:-insiders)?:\/\/file\//iu.test(value)) {
      value = new URL(value).pathname
    } else value = value.replace(/[?#].*$/u, "")
    try { value = decodeURIComponent(value) } catch { /* Bare Windows paths may contain literal percent signs. */ }
    if (markdownUncRoot && value.startsWith("\\") && !value.startsWith("\\\\")) value = `\\${value}`
    value = value.replace(/(?::\d+){1,2}$/u, "")
  } catch { return null }
  const file = normalizeAbsolutePath(value)
  const root = normalizeAbsolutePath(workspaceRoot.replace(/^local:/u, ""))
  if (!file || !root) return null
  const rootPrefix = root.endsWith("/") ? root : `${root}/`
  const windows = /^[a-z]:\//iu.test(root) || root.startsWith("//")
  const bound = windows ? file.toLowerCase().startsWith(rootPrefix.toLowerCase()) : file.startsWith(rootPrefix)
  return bound && file.length > rootPrefix.length ? file.slice(rootPrefix.length) : null
}
