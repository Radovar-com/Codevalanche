export const CODEVALANCHE_SOURCE_BINDING_ATTRIBUTE = "data-codevalanche-source"
const MAX_CODEVALANCHE_SOURCE_COMPONENT_LENGTH = 160

export function serializeCodevalanchePreviewSourceBinding(input: {
  column?: number | null
  component?: string | null
  line?: number | null
  path: string
}) {
  return [
    input.path,
    input.line ? String(input.line) : "",
    input.column ? String(input.column) : "",
    input.component || "",
  ].map(encodeURIComponent).join(":")
}

function parseCodevalanchePreviewSourceBinding(value: string | null | undefined) {
  const raw = value?.trim()
  if (!raw) return null
  const [decodedPathValue, lineValue, columnValue, componentValue] = raw.split(":").map((part) => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  })
  const pathValue = sanitizeCodevalanchePreviewSourcePath(decodedPathValue)
  if (!pathValue || !isSafeCodevalanchePreviewSourcePath(pathValue)) return null
  return {
    column: parsePositiveInteger(columnValue),
    component: sanitizeCodevalanchePreviewSourceComponent(componentValue),
    line: parsePositiveInteger(lineValue),
    path: normalizeWorkspaceSourcePath(pathValue),
  }
}

function inferCodevalanchePreviewSourcePathFromRoute(pageRoute: string) {
  const pathname = normalizeRoutePath(pageRoute)
  if (!pathname) return null
  if (pathname === "/") return "app/page.tsx"
  const routeSegments = pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment))
    .filter((segment) => !segment.startsWith("(") && !segment.startsWith("@"))
  if (routeSegments.length === 0) return "app/page.tsx"
  if (routeSegments.some((segment) => segment === ".." || segment.includes("\\"))) return null
  return `app/${routeSegments.join("/")}/page.tsx`
}

function normalizeRoutePath(pageRoute: string) {
  const trimmed = pageRoute.trim()
  if (!trimmed) return "/"
  try {
    return new URL(trimmed, "http://codevalanche.local").pathname || "/"
  } catch {
    return trimmed.split(/[?#]/)[0] || "/"
  }
}

function normalizeWorkspaceSourcePath(pathValue: string) {
  return pathValue.replace(/\\/g, "/").replace(/^\/+/, "")
}

function sanitizeCodevalanchePreviewSourcePath(pathValue: string | undefined) {
  const trimmed = pathValue?.trim()
  if (!trimmed || Array.from(trimmed).some(isCodevalancheSourceControlCharacter)) return null
  return trimmed
}

function sanitizeCodevalanchePreviewSourceComponent(value: string | null | undefined) {
  const sanitized = Array.from(value || "", (character) =>
    isCodevalancheSourceControlCharacter(character) ? " " : character
  ).join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CODEVALANCHE_SOURCE_COMPONENT_LENGTH)
  return sanitized || null
}

function isCodevalancheSourceControlCharacter(character: string) {
  const codePoint = character.codePointAt(0) ?? 0
  return codePoint <= 31 ||
    (codePoint >= 127 && codePoint <= 159) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029
}

function isSafeCodevalanchePreviewSourcePath(pathValue: string) {
  const sanitized = sanitizeCodevalanchePreviewSourcePath(pathValue)
  if (!sanitized) return false
  const normalized = normalizeWorkspaceSourcePath(sanitized)
  return (
    /^(app|components|lib)\/.+\.(tsx|ts|jsx|js)$/.test(normalized) || normalized === "index.html"
  ) && !normalized.split("/").includes("..")
}

function parsePositiveInteger(value: string | undefined) {
  if (!value || !/^[1-9]\d*$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/**
 * A source file an annotation may name to the agent: one known to exist in the
 * workspace. An annotation sends a path only when it is one of:
 *
 * - `explicit`: the element's own `data-codevalanche-source`, and the file is there;
 * - `runtime`: where the page's own framework says the element was written (React's
 *   debug source or stack read back through the module's source map, Svelte's or
 *   Vue's dev metadata), once a workspace file is found at that path;
 * - `preview_entrypoint`: the static preview's own entry file, which the preview serves;
 * - `route_file`: the route's page file in a Next.js preview, and the file is there.
 *
 * Anything else is omitted. "Is there" is asked of the workspace through
 * `fileExists`; a probe that fails counts as "not there".
 */
export type CodevalancheVerifiedPreviewSource = {
  path: string
  line: number | null
  column: number | null
  component: string | null
  confidence: "explicit" | "runtime" | "preview_entrypoint" | "route_file"
}

const ROUTE_FILE_EXTENSIONS = ["tsx", "jsx", "js"] as const

export async function resolveCodevalancheVerifiedPreviewSource(input: {
  componentId?: string | null
  pageRoute: string
  sourceBinding?: string | null
  /**
   * The workspace preview the element was picked in. Null for any other page:
   * a page's framework is known only for the project's own preview.
   */
  preview: { runtimeKind?: string | null; sourceEntrypoint?: string | null } | null
  /** Where the page itself says the element was written (annotation wave 1). */
  sourceLocation?: { file: string; line: number | null; column: number | null } | null
  /** The nearest component, as the page names it. */
  component?: string | null
  fileExists: (relativePath: string) => Promise<boolean>
}): Promise<CodevalancheVerifiedPreviewSource | null> {
  const componentId = sanitizeCodevalanchePreviewSourceComponent(input.componentId)
  const explicit = parseCodevalanchePreviewSourceBinding(input.sourceBinding)
  if (explicit && await probeCodevalancheSourceFile(input.fileExists, explicit.path)) {
    return {
      path: explicit.path,
      line: explicit.line,
      column: explicit.column,
      component: explicit.component || componentId,
      confidence: "explicit",
    }
  }
  const runtime = await resolveCodevalancheRuntimeSourceFile(input.sourceLocation?.file, input.fileExists)
  if (runtime) {
    return {
      path: runtime,
      line: readPosition(input.sourceLocation?.line),
      column: readPosition(input.sourceLocation?.column),
      component: sanitizeCodevalanchePreviewSourceComponent(input.component) || componentId,
      confidence: "runtime",
    }
  }
  const entrypoint = input.preview?.runtimeKind === "static"
    ? sanitizeCodevalanchePreviewSourcePath(input.preview.sourceEntrypoint || undefined)
    : null
  if (entrypoint && isSafeCodevalanchePreviewSourcePath(entrypoint)) {
    return {
      path: normalizeWorkspaceSourcePath(entrypoint),
      line: null,
      column: null,
      component: componentId,
      confidence: "preview_entrypoint",
    }
  }
  // Route files mean something only in a Next.js App Router project.
  if (input.preview?.runtimeKind !== "next") return null
  for (const candidate of listCodevalancheNextRouteFileCandidates(input.pageRoute)) {
    if (await probeCodevalancheSourceFile(input.fileExists, candidate)) {
      return { path: candidate, line: null, column: null, component: componentId, confidence: "route_file" }
    }
  }
  return null
}

const RUNTIME_SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|html)$/i
const RUNTIME_SOURCE_MAX_SEGMENTS = 8

/**
 * The workspace file a page's own path names. The page writes it as its
 * framework or source map does: relative to the project (`src/App.tsx`),
 * served (`/src/App.tsx`) or absolute (`C:/work/shop/src/App.tsx`). Candidates
 * are the path's trailing parts, longest first and at most eight segments, and
 * the first one the workspace has wins. A dependency, a path that climbs out
 * (`..`) or a file that is not code is never named.
 */
export async function resolveCodevalancheRuntimeSourceFile(
  file: string | null | undefined,
  fileExists: (relativePath: string) => Promise<boolean>,
): Promise<string | null> {
  const sanitized = sanitizeCodevalanchePreviewSourcePath(file ?? undefined)
  if (!sanitized) return null
  const normalized = sanitized.replace(/\\/g, "/").replace(/^[A-Za-z]:\//, "/").replace(/[?#].*$/, "")
  if (!RUNTIME_SOURCE_EXTENSION.test(normalized)) return null
  const segments = normalized.split("/").filter((segment) => segment && segment !== ".")
  if (segments.length === 0 || segments.includes("..") || segments.includes("node_modules")) return null
  const tail = segments.slice(-RUNTIME_SOURCE_MAX_SEGMENTS)
  for (let start = 0; start < tail.length; start += 1) {
    const candidate = tail.slice(start).join("/")
    if (await probeCodevalancheSourceFile(fileExists, candidate)) return candidate
  }
  return null
}

function readPosition(value: number | null | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
}

/** Where a Next.js App Router page for this route can live; the first one that exists wins. */
export function listCodevalancheNextRouteFileCandidates(pageRoute: string): string[] {
  const inferred = inferCodevalanchePreviewSourcePathFromRoute(pageRoute)
  if (!inferred) return []
  const stem = inferred.replace(/\.tsx$/, "")
  const candidates: string[] = []
  for (const root of ["", "src/"]) {
    for (const extension of ROUTE_FILE_EXTENSIONS) candidates.push(`${root}${stem}.${extension}`)
  }
  return candidates
}

export function formatCodevalancheVerifiedPreviewSource(source: CodevalancheVerifiedPreviewSource) {
  const position = source.line ? `:${source.line}${source.column ? `:${source.column}` : ""}` : ""
  const component = sanitizeCodevalanchePreviewSourceComponent(source.component)
  return `${source.path}${position}${component ? ` (${component})` : ""}`
}

async function probeCodevalancheSourceFile(fileExists: (relativePath: string) => Promise<boolean>, relativePath: string) {
  if (relativePath.split("/").includes("..")) return false
  try {
    return (await fileExists(relativePath)) === true
  } catch {
    return false
  }
}
