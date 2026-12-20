/**
 * Client-safe plugin contracts: the MCP transport shape and the "Add MCP
 * server" dialog draft builder.
 *
 * This module imports nothing from Node. The Settings "Plugins" section is a
 * Client Component and reaches these values directly; the registry
 * (`codevalancheDesktopPluginRegistry.ts`, which needs `node:fs` and friends)
 * re-exports them so server code keeps a single import site. A value import
 * from the registry inside a Client Component drags `node:fs` into the Studio
 * client graph and fails the Next build for /studio
 * (`tests/codevalanche-studio-client-graph-server-only-imports.test.mts`).
 */

export type CodevalancheDesktopPluginMcpTransport =
  | Readonly<{ type: "stdio"; command: string; args: readonly string[]; env: Readonly<Record<string, string>> }>
  | Readonly<{ type: "http"; url: string; headers: Readonly<Record<string, string>> }>

/** The "Add MCP server" dialog draft: a hosted URL wins, otherwise a local command. */
export function buildCodevalancheDesktopPluginTransportDraft(input: {
  url: string
  command: string
  args: string
}): CodevalancheDesktopPluginMcpTransport | null {
  const url = input.url.trim()
  if (/^https?:\/\//iu.test(url)) return { type: "http", url, headers: {} }
  const command = input.command.trim()
  if (!command) return null
  return { type: "stdio", command, args: input.args.trim() ? input.args.trim().split(/\s+/u) : [], env: {} }
}
