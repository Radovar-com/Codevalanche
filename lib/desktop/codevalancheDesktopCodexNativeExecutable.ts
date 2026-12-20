import { existsSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { resolveCodevalancheDesktopPackagedCodexExecutable } from "./codevalancheDesktopPackagedCodexExecutable.ts"
export { resolveCodevalancheDesktopPackagedCodexExecutable } from "./codevalancheDesktopPackagedCodexExecutable.ts"

import { resolveCodevalancheRuntimePackById } from "../ai/runtimePackRegistry.ts"

const CODEX_NATIVE_PACKAGE_BY_TARGET: Record<string, string> = {
  "x86_64-unknown-linux-musl": "@openai/codex-linux-x64",
  "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
  "x86_64-apple-darwin": "@openai/codex-darwin-x64",
  "aarch64-apple-darwin": "@openai/codex-darwin-arm64",
  "x86_64-pc-windows-msvc": "@openai/codex-win32-x64",
  "aarch64-pc-windows-msvc": "@openai/codex-win32-arm64",
}

export function resolveCodevalancheDesktopCodexNativeExecutable(
  startDir = process.cwd(),
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
  options: {
    readonly stateRoot?: string
    readonly resourcesPath?: string
    /**
     * The activated-runtime-pack lookup, injected so the ORDER below is a
     * property a test can execute.
     *
     * Production passes nothing and gets `resolveCodevalancheRuntimePackById`.
     * A test cannot realistically build a valid activation — the verifier pins
     * every payload member's size and SHA-256 against the committed descriptor,
     * which means materialising the real 408 MB tree, and it refuses reparse
     * points so a junction will not stand in for it. Injecting the lookup keeps
     * the precedence rule provable without weakening any of that: the
     * verification still lives entirely inside the real resolver.
     */
    readonly resolveActivePack?: (packId: string, input: {
      readonly stateRoot?: string
      readonly resourcesPath?: string
    }) => { readonly entrypointPath: string } | null
  } = {},
): string | null {
  const targetTriple = resolveCodevalancheDesktopCodexTargetTriple(platform, arch)
  if (!targetTriple) return null
  const platformPackage = CODEX_NATIVE_PACKAGE_BY_TARGET[targetTriple]
  if (!platformPackage) return null

  if (platform === "win32" && arch === "x64") {
    // ORDER: AN ACTIVATED SIGNED PACK, THEN THE BINARY THIS BUILD SHIPS.
    //
    // WHY THE SHIPPED BINARY IS THE FLOOR AND NOT THE CEILING. Codex used to be
    // reachable ONLY through the on-demand runtime pack. Nothing in the product
    // ever called the install endpoint, so no installation grew an
    // `active-codex-cli-win32-x64.json` pointer, so this function returned null
    // in every packaged app — the runtime inventory reported `codex: missing`,
    // the harness projection reported `codex: absent`, and the model picker
    // silently dropped every `openai:*` and `codex:*` option. Owner decision
    // 2026-08-30: ship the binary, so a fresh install has Codex with no extra
    // step. `scripts/prepare-codevalanche-codex-cli-package.mjs` stages it and
    // the payload map puts it at `resources/runtime/codex-cli/`.
    //
    // WHY THE PACK STILL WINS WHEN ONE IS ACTIVE. The pack is the SIGNED UPDATE
    // channel for this engine: an active pointer means the activation path
    // verified a publisher signature and a pinned descriptor hash and committed
    // to that build. Putting the bundle first would make every future signed
    // Codex update dead on arrival — an update mechanism that the thing it
    // updates silently overrides is not one.
    //
    // Newer packs retain the signed manifest next to their payload; the
    // registry verifies that anchor, each member and the publisher. Productive
    // consumers capture path/hash/version together through TrustedRuntime.
    const stateRoot = options.stateRoot ?? process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
    const resolveActivePack = options.resolveActivePack ?? resolveCodevalancheRuntimePackById
    const active = resolveActivePack("codex-cli-win32-x64", {
      stateRoot,
      resourcesPath: options.resourcesPath,
    })
    if (active) return active.entrypointPath
    const packaged = resolveCodevalancheDesktopPackagedCodexExecutable(options.resourcesPath)
    if (packaged) return packaged
  }
  if (platform === "win32") return null

  const binaryName = "codex"
  let current = path.resolve(/* turbopackIgnore: true */ startDir)
  for (let depth = 0; depth < 8; depth++) {
    const candidates = [
      path.join(/* turbopackIgnore: true */ current, "node_modules", platformPackage, "vendor", targetTriple, "bin", binaryName),
      path.join(/* turbopackIgnore: true */ current, "node_modules", platformPackage, "vendor", targetTriple, "codex", binaryName),
      path.join(/* turbopackIgnore: true */ current, "node_modules", "@openai", "codex", "vendor", targetTriple, "bin", binaryName),
      path.join(/* turbopackIgnore: true */ current, "node_modules", "@openai", "codex", "vendor", targetTriple, "codex", binaryName),
    ]
    const executable = candidates.find((candidate) => (
      existsSync(/* turbopackIgnore: true */ candidate)
    ))
    if (executable) return executable
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  return null
}

function resolveCodevalancheDesktopCodexTargetTriple(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
) {
  if (platform === "linux" || platform === "android") {
    if (arch === "x64") return "x86_64-unknown-linux-musl"
    if (arch === "arm64") return "aarch64-unknown-linux-musl"
  }
  if (platform === "darwin") {
    if (arch === "x64") return "x86_64-apple-darwin"
    if (arch === "arm64") return "aarch64-apple-darwin"
  }
  if (platform === "win32") {
    if (arch === "x64") return "x86_64-pc-windows-msvc"
    if (arch === "arm64") return "aarch64-pc-windows-msvc"
  }
  return null
}
