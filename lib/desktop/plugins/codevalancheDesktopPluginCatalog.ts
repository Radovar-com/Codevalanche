/**
 * Starter catalog for the Plugins settings section. Every entry records where
 * it was verified (date + public source) and how it becomes usable:
 *
 * - `mcp-http`: a hosted MCP server. "Install" writes the URL into the registry
 *   and nothing else; the harness performs OAuth the first time it connects,
 *   which is why a fresh install reads "needs sign-in".
 * - `claude-plugin`: a plugin in a public Claude Code marketplace. Codevalanche
 *   does not clone or execute it: it shows the exact `claude plugin install`
 *   command and detects the install through the Claude Code import.
 * - `codex-plugin`: a plugin the Codex app / CLI bundles or installs from its own
 *   marketplace. Detected through the Codex import; no install from here.
 * - `builtin`: a Codevalanche capability that exists in the app itself.
 * - `coming-soon`: no public MCP server or skill was found when the catalog was
 *   written; the row is shown so the roadmap is honest rather than hidden.
 */

import type {
  CodevalancheDesktopPluginEntry,
  CodevalancheDesktopPluginKind,
  CodevalancheDesktopPluginRegistryDocument,
} from "../codevalancheDesktopPluginRegistry.ts"

type CodevalancheDesktopPluginCatalogInstall =
  | Readonly<{ kind: "mcp-http"; url: string; auth: "oauth" | "oauth-client" | "none" }>
  | Readonly<{ kind: "claude-plugin"; marketplace: string; marketplaceRepo: string; plugin: string }>
  | Readonly<{ kind: "codex-plugin"; plugin: string; marketplace: string }>
  | Readonly<{ kind: "builtin"; entryId: string }>
  | Readonly<{ kind: "coming-soon" }>

export type CodevalancheDesktopPluginCatalogEntry = Readonly<{
  id: string
  kind: CodevalancheDesktopPluginKind
  name: string
  descriptionKey: string
  iconId: string
  sourceLabel: string
  sourceUrl: string
  /** Names Claude Code / Codex give the same thing, used to detect an existing install. */
  aliases: readonly string[]
  install: CodevalancheDesktopPluginCatalogInstall
  windows: "supported" | "unsupported" | "unknown"
  verifiedAt: string
  sources: readonly string[]
}>

export type CodevalancheDesktopPluginAvailability =
  | "installed"
  | "available"
  | "needs_auth"
  | "not_available_on_windows"
  | "coming_soon"

const CLAUDE_SKILLS_REPO = "https://github.com/anthropics/skills"
const CLAUDE_OFFICIAL_REPO = "https://github.com/anthropics/claude-plugins-official"
const CODEX_PLUGINS_DOC = "https://developers.openai.com/codex/plugins"
const VERIFIED = "2026-09-05"

export const CODEVALANCHE_DESKTOP_PLUGIN_CATALOG: readonly CodevalancheDesktopPluginCatalogEntry[] = [
  {
    id: "github",
    kind: "mcp",
    name: "GitHub",
    descriptionKey: "settings.plugins.catalog.github",
    iconId: "github",
    sourceLabel: "github.com",
    sourceUrl: "https://github.com/github/github-mcp-server",
    aliases: ["github", "github-mcp-server"],
    install: { kind: "mcp-http", url: "https://api.githubcopilot.com/mcp/", auth: "oauth" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [
      "https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md",
      "https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server",
    ],
  },
  {
    id: "figma",
    kind: "mcp",
    name: "Figma",
    descriptionKey: "settings.plugins.catalog.figma",
    iconId: "figma",
    sourceLabel: "figma.com",
    sourceUrl: "https://developers.figma.com/docs/figma-mcp-server/",
    aliases: ["figma", "figma-mcp", "figma-remote-mcp"],
    install: { kind: "mcp-http", url: "https://mcp.figma.com/mcp", auth: "oauth" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [
      "https://help.figma.com/hc/en-us/articles/35281350665623-Figma-MCP-collection-How-to-set-up-the-Figma-remote-MCP-server",
      "https://developers.figma.com/docs/figma-mcp-server/",
    ],
  },
  {
    id: "google-drive",
    kind: "mcp",
    name: "Google Drive",
    descriptionKey: "settings.plugins.catalog.googleDrive",
    iconId: "google-drive",
    sourceLabel: "developers.google.com",
    sourceUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    aliases: ["google-drive", "gdrive", "drive"],
    install: { kind: "mcp-http", url: "https://drivemcp.googleapis.com/mcp/v1", auth: "oauth-client" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: ["https://developers.google.com/workspace/guides/configure-mcp-servers"],
  },
  {
    id: "gmail",
    kind: "mcp",
    name: "Gmail",
    descriptionKey: "settings.plugins.catalog.gmail",
    iconId: "gmail",
    sourceLabel: "developers.google.com",
    sourceUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    aliases: ["gmail"],
    install: { kind: "mcp-http", url: "https://gmailmcp.googleapis.com/mcp/v1", auth: "oauth-client" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: ["https://developers.google.com/workspace/guides/configure-mcp-servers"],
  },
  {
    id: "vercel",
    kind: "mcp",
    name: "Vercel",
    descriptionKey: "settings.plugins.catalog.vercel",
    iconId: "vercel",
    sourceLabel: "vercel.com",
    sourceUrl: "https://vercel.com/docs/agent-resources/vercel-mcp",
    aliases: ["vercel"],
    install: { kind: "mcp-http", url: "https://mcp.vercel.com", auth: "oauth" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: ["https://vercel.com/docs/agent-resources/vercel-mcp", "https://vercel.com/changelog/vercels-mcp"],
  },
  {
    id: "lovable",
    kind: "mcp",
    name: "Lovable",
    descriptionKey: "settings.plugins.catalog.lovable",
    iconId: "lovable",
    sourceLabel: "lovable.dev",
    sourceUrl: "https://docs.lovable.dev/integrations/lovable-mcp-server",
    aliases: ["lovable"],
    install: { kind: "mcp-http", url: "https://mcp.lovable.dev", auth: "oauth" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: ["https://docs.lovable.dev/integrations/lovable-mcp-server", "https://lovable.dev/mcp"],
  },
  {
    id: "data-analytics",
    kind: "plugin",
    name: "Data Analytics",
    descriptionKey: "settings.plugins.catalog.dataAnalytics",
    iconId: "data-analytics",
    sourceLabel: "Codevalanche",
    sourceUrl: CLAUDE_OFFICIAL_REPO,
    aliases: ["data-analytics", "data"],
    install: { kind: "coming-soon" },
    windows: "unknown",
    verifiedAt: VERIFIED,
    sources: [CLAUDE_OFFICIAL_REPO],
  },
  {
    id: "code-review",
    kind: "plugin",
    name: "Code Review",
    descriptionKey: "settings.plugins.catalog.codeReview",
    iconId: "code-review",
    sourceLabel: "claude-plugins-official",
    sourceUrl: CLAUDE_OFFICIAL_REPO,
    aliases: ["code-review", "code-review@claude-plugins-official"],
    install: { kind: "claude-plugin", marketplace: "claude-plugins-official", marketplaceRepo: CLAUDE_OFFICIAL_REPO, plugin: "code-review" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [`${CLAUDE_OFFICIAL_REPO}/blob/main/.claude-plugin/marketplace.json`],
  },
  {
    id: "frontend-design",
    kind: "plugin",
    name: "Frontend Design",
    descriptionKey: "settings.plugins.catalog.frontendDesign",
    iconId: "frontend-design",
    sourceLabel: "claude-plugins-official",
    sourceUrl: CLAUDE_OFFICIAL_REPO,
    aliases: ["frontend-design", "frontend-design@claude-plugins-official"],
    install: { kind: "claude-plugin", marketplace: "claude-plugins-official", marketplaceRepo: CLAUDE_OFFICIAL_REPO, plugin: "frontend-design" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [`${CLAUDE_OFFICIAL_REPO}/blob/main/.claude-plugin/marketplace.json`],
  },
  {
    id: "deep-research",
    kind: "plugin",
    name: "Deep Research",
    descriptionKey: "settings.plugins.catalog.deepResearch",
    iconId: "deep-research",
    sourceLabel: "Codevalanche",
    sourceUrl: CLAUDE_SKILLS_REPO,
    aliases: ["deep-research"],
    install: { kind: "coming-soon" },
    windows: "unknown",
    verifiedAt: VERIFIED,
    sources: [CLAUDE_SKILLS_REPO],
  },
  {
    id: "documents",
    kind: "plugin",
    name: "Documents",
    descriptionKey: "settings.plugins.catalog.documents",
    iconId: "documents",
    sourceLabel: "anthropics/skills",
    sourceUrl: CLAUDE_SKILLS_REPO,
    aliases: ["docx", "documents", "documents@openai-primary-runtime", "document-skills"],
    install: { kind: "claude-plugin", marketplace: "anthropic-agent-skills", marketplaceRepo: CLAUDE_SKILLS_REPO, plugin: "document-skills" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [CLAUDE_SKILLS_REPO, CODEX_PLUGINS_DOC],
  },
  {
    id: "spreadsheets",
    kind: "plugin",
    name: "Spreadsheets",
    descriptionKey: "settings.plugins.catalog.spreadsheets",
    iconId: "spreadsheets",
    sourceLabel: "anthropics/skills",
    sourceUrl: CLAUDE_SKILLS_REPO,
    aliases: ["xlsx", "spreadsheets", "spreadsheets@openai-primary-runtime"],
    install: { kind: "claude-plugin", marketplace: "anthropic-agent-skills", marketplaceRepo: CLAUDE_SKILLS_REPO, plugin: "document-skills" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [CLAUDE_SKILLS_REPO, CODEX_PLUGINS_DOC],
  },
  {
    id: "presentations",
    kind: "plugin",
    name: "Presentations",
    descriptionKey: "settings.plugins.catalog.presentations",
    iconId: "presentations",
    sourceLabel: "anthropics/skills",
    sourceUrl: CLAUDE_SKILLS_REPO,
    aliases: ["pptx", "presentations", "presentations@openai-primary-runtime"],
    install: { kind: "claude-plugin", marketplace: "anthropic-agent-skills", marketplaceRepo: CLAUDE_SKILLS_REPO, plugin: "document-skills" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [CLAUDE_SKILLS_REPO, CODEX_PLUGINS_DOC],
  },
  {
    id: "pdf",
    kind: "plugin",
    name: "PDF",
    descriptionKey: "settings.plugins.catalog.pdf",
    iconId: "pdf",
    sourceLabel: "anthropics/skills",
    sourceUrl: CLAUDE_SKILLS_REPO,
    aliases: ["pdf", "pdf@openai-primary-runtime"],
    install: { kind: "claude-plugin", marketplace: "anthropic-agent-skills", marketplaceRepo: CLAUDE_SKILLS_REPO, plugin: "document-skills" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [CLAUDE_SKILLS_REPO, CODEX_PLUGINS_DOC],
  },
  {
    id: "template-creator",
    kind: "plugin",
    name: "Template Creator",
    descriptionKey: "settings.plugins.catalog.templateCreator",
    iconId: "template-creator",
    sourceLabel: "Codex",
    sourceUrl: CODEX_PLUGINS_DOC,
    aliases: ["template-creator", "template-creator@openai-primary-runtime"],
    install: { kind: "codex-plugin", plugin: "template-creator", marketplace: "openai-primary-runtime" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [CODEX_PLUGINS_DOC],
  },
  {
    id: "sites",
    kind: "plugin",
    name: "Sites",
    descriptionKey: "settings.plugins.catalog.sites",
    iconId: "sites",
    sourceLabel: "Codex",
    sourceUrl: CODEX_PLUGINS_DOC,
    aliases: ["sites", "sites@openai-bundled"],
    install: { kind: "codex-plugin", plugin: "sites", marketplace: "openai-bundled" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [CODEX_PLUGINS_DOC],
  },
  {
    id: "visualize",
    kind: "plugin",
    name: "Visualize",
    descriptionKey: "settings.plugins.catalog.visualize",
    iconId: "visualize",
    sourceLabel: "Codex",
    sourceUrl: CODEX_PLUGINS_DOC,
    aliases: ["visualize", "visualize@openai-bundled"],
    install: { kind: "codex-plugin", plugin: "visualize", marketplace: "openai-bundled" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [CODEX_PLUGINS_DOC],
  },
  {
    id: "computer-use",
    kind: "builtin",
    name: "Computer Use",
    descriptionKey: "settings.plugins.catalog.computerUse",
    iconId: "computer-use",
    sourceLabel: "Codevalanche",
    sourceUrl: "",
    aliases: ["computer-use", "computer-use@openai-bundled", "unified-computer-use@openai-bundled"],
    install: { kind: "builtin", entryId: "builtin:computer-use" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [],
  },
  {
    id: "browser",
    kind: "builtin",
    name: "Browser",
    descriptionKey: "settings.plugins.catalog.browser",
    iconId: "browser",
    sourceLabel: "Codevalanche",
    sourceUrl: "",
    aliases: ["browser", "browser@openai-bundled", "chrome@openai-bundled"],
    install: { kind: "builtin", entryId: "builtin:browser" },
    windows: "supported",
    verifiedAt: VERIFIED,
    sources: [],
  },
]

/** Product names of the harnesses, shown as-is in every locale. */
export const CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  codevalanche: "Codevalanche",
}

export function findCodevalancheDesktopPluginCatalogEntry(id: string): CodevalancheDesktopPluginCatalogEntry | null {
  return CODEVALANCHE_DESKTOP_PLUGIN_CATALOG.find((entry) => entry.id === id) ?? null
}

/** The registry entries that satisfy a catalog entry (installed through Codevalanche or detected by import). */
export function listCodevalancheDesktopPluginCatalogMatches(
  catalog: CodevalancheDesktopPluginCatalogEntry,
  document: CodevalancheDesktopPluginRegistryDocument,
): CodevalancheDesktopPluginEntry[] {
  return document.entries.filter((entry) => {
    const install = catalog.install
    if (install.kind === "builtin") return entry.kind === "builtin" && entry.id === install.entryId
    if (install.kind === "mcp-http") {
      if (entry.kind !== "mcp" || entry.mcp?.type !== "http") return false
      // A display name or a claimed catalog ID is not evidence of origin.
      try { return new URL(entry.mcp.url).href === new URL(install.url).href } catch { return false }
    }
    if (install.kind === "claude-plugin" || install.kind === "codex-plugin") {
      const harness = install.kind === "claude-plugin" ? "claude-code" : "codex"
      if (entry.kind !== "plugin") return false
      if (entry.origin === harness && entry.id === `skill:${harness}:${install.plugin}@${install.marketplace}`) return true
      return entry.origin === "codex" && catalog.aliases.some(alias => alias.includes("@")
        && entry.id === `skill:codex:${alias}`)
    }
    return false
  })
}

export function resolveCodevalancheDesktopPluginCatalogAvailability(input: {
  catalog: CodevalancheDesktopPluginCatalogEntry
  document: CodevalancheDesktopPluginRegistryDocument
  platform: NodeJS.Platform
}): { availability: CodevalancheDesktopPluginAvailability; matches: CodevalancheDesktopPluginEntry[] } {
  const matches = listCodevalancheDesktopPluginCatalogMatches(input.catalog, input.document)
  if (input.catalog.install.kind === "coming-soon") return { availability: "coming_soon", matches }
  if (input.platform === "win32" && input.catalog.windows === "unsupported") {
    return { availability: "not_available_on_windows", matches }
  }
  if (matches.length > 0) return { availability: "installed", matches }
  if (input.catalog.install.kind === "mcp-http" && input.catalog.install.auth !== "none") {
    return { availability: "needs_auth", matches }
  }
  return { availability: "available", matches }
}

/** The exact command a user runs in the harness to install a marketplace plugin. Codevalanche never runs it. */
export function buildCodevalancheDesktopPluginInstallCommand(catalog: CodevalancheDesktopPluginCatalogEntry): string | null {
  const install = catalog.install
  if (install.kind === "claude-plugin") {
    return `claude plugin marketplace add ${install.marketplaceRepo.replace("https://github.com/", "")} && claude plugin install ${install.plugin}@${install.marketplace}`
  }
  if (install.kind === "codex-plugin") return `codex plugin add ${install.plugin}@${install.marketplace}`
  return null
}
