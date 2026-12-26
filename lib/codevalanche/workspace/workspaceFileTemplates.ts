import type {
  CodevalancheWorkspaceFileTemplateId,
  CodevalancheWorkspaceFileTemplateOption,
} from "./workspaceSchemas.ts"

const FILE_TEMPLATE_OPTIONS: CodevalancheWorkspaceFileTemplateOption[] = [
  {
    id: "route_page",
    label: "Route page",
    description: "Minimal Next.js App Router page with no project-library assumptions.",
    defaultPath: "app/new-flow/page.tsx",
  },
  {
    id: "component",
    label: "Reusable component",
    description: "Named TSX component designed for developer handoff and reuse.",
    defaultPath: "components/generated/FeatureCard.tsx",
  },
  {
    id: "contract",
    label: "Contract module",
    description: "Extractable TypeScript contract for state, validation, or webview handoff.",
    defaultPath: "lib/contracts/generatedFlow.ts",
  },
]

export function listCodevalancheWorkspaceFileTemplates() {
  return FILE_TEMPLATE_OPTIONS
}

/**
 * The templates are TypeScript, and two of them are JSX: a note, a style sheet
 * or a script in another language starts empty instead of holding a page.
 */
function templateFitsPath(path: string, templateId: CodevalancheWorkspaceFileTemplateId): boolean {
  const extension = /\.([^./\\]+)$/u.exec(path)?.[1]?.toLowerCase() ?? ""
  if (extension === "tsx") return true
  if (["ts", "mts", "cts"].includes(extension)) return templateId === "contract"
  return ["jsx", "js"].includes(extension) && templateId === "route_page"
}

export function buildCodevalancheWorkspaceFileTemplate(input: {
  path: string
  templateId: CodevalancheWorkspaceFileTemplateId
  title?: string
  workspaceName: string
}) {
  if (!templateFitsPath(input.path, input.templateId)) return ""
  const displayTitle = input.title?.trim() || titleFromPath(input.path)
  const symbolName = buildSymbolName(input.path, input.templateId)

  switch (input.templateId) {
    case "route_page":
      return buildRoutePageTemplate({ title: displayTitle })
    case "component":
      return buildComponentTemplate({ title: displayTitle, componentName: symbolName })
    case "contract":
      return buildContractTemplate({ title: displayTitle, contractName: symbolName })
    default:
      return assertNeverTemplate(input.templateId)
  }
}

function buildRoutePageTemplate(input: { title: string }) {
  return [
    "export default function GeneratedRoutePage() {",
    "  return (",
    '    <main className="page-shell">',
    '      <section className="hero-card hero-card--narrow">',
    '        <p className="eyebrow">Implementation artifact</p>',
    `        <h1>${escapeJsxText(input.title)}</h1>`,
    '        <p className="lede">',
    "          This route was created as real Tier 2 source code and can be extended by the agent or a developer.",
    "        </p>",
    "      </section>",
    "    </main>",
    "  )",
    "}",
    "",
  ].join("\n")
}

function buildComponentTemplate(input: { title: string; componentName: string }) {
  return [
    'import type { ReactNode } from "react"',
    `type ${input.componentName}Props = {`,
    "  title?: string",
    "  children?: ReactNode",
    "}",
    "",
    `export function ${input.componentName}({ title = ${JSON.stringify(input.title)}, children }: ${input.componentName}Props) {`,
    "  return (",
    '    <section className="hero-card hero-card--narrow">',
    '      <p className="eyebrow">Reusable component</p>',
    "      <h1>{title}</h1>",
    '      <p className="lede">',
    "        This component was created as a reusable implementation artifact for developer handoff.",
    "      </p>",
    "      {children ? <div className=\"flow-form\">{children}</div> : null}",
    "    </section>",
    "  )",
    "}",
    "",
  ].join("\n")
}

function buildContractTemplate(input: { title: string; contractName: string }) {
  const baseName = input.contractName.replace(/Contract$/g, "")
  const stateName = `${baseName}States`
  const validationName = `${baseName}ValidationRules`

  return [
    `export const ${stateName} = {`,
    '  entry: "entry",',
    '  review: "review",',
    '  complete: "complete",',
    "} as const",
    "",
    `export const ${validationName} = {`,
    "  reference: {",
    '    rule: "required",',
    "    value: true,",
    `    message: ${JSON.stringify(`${input.title} requires a reference value.`)},`,
    "  },",
    "} as const",
    "",
    `export type ${baseName}State = keyof typeof ${stateName}`,
    "",
  ].join("\n")
}

function titleFromPath(filePath: string) {
  const filename = filePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .at(-1)
    ?.replace(/\.(tsx|ts|jsx|js|md)$/i, "")

  if (!filename || filename === "page" || filename === "index") {
    const routeSegment = filePath
      .split(/[\\/]+/)
      .filter((segment) => segment && !["app", "page.tsx", "page.jsx"].includes(segment))
      .at(-1)

    return toTitleCase(routeSegment || "Generated screen")
  }

  return toTitleCase(filename)
}

function buildSymbolName(filePath: string, templateId: CodevalancheWorkspaceFileTemplateId) {
  const filename = filePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .at(-1)
    ?.replace(/\.(tsx|ts|jsx|js)$/i, "") || "Generated"
  const base = filename === "page" || filename === "index"
    ? titleFromPath(filePath)
    : filename
  const pascal = toPascalCase(base)

  if (templateId === "component") {
    return pascal.endsWith("Component") ? pascal : `${pascal}Component`
  }

  if (templateId === "contract") {
    return pascal.endsWith("Contract") ? pascal : `${pascal}Contract`
  }

  return pascal
}

function toTitleCase(value: string) {
  return value
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase()) || "Generated screen"
}

function toPascalCase(value: string) {
  const normalized = value
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join("")

  if (!normalized) {
    return "Generated"
  }

  return /^\d/.test(normalized) ? `Generated${normalized}` : normalized
}

function escapeJsxText(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function assertNeverTemplate(templateId: never): never {
  throw new Error(`Unsupported file template: ${templateId}`)
}
