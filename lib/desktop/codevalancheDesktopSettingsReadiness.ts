import {
  buildCodevalancheProviderConnectionNeedsAuth,
  projectCodevalancheProviderConnectionStatusToRuntimeStatusWord,
} from "../ai/codevalancheProviderConnectionStatus.ts"
import { getCodevalancheDesktopAiProviderDefinition } from "./codevalancheDesktopProviderCatalog.ts"
import type {
  CodevalancheDesktopProviderSettings,
  CodevalancheDesktopRuntimeProviderStatus,
  CodevalancheDesktopSettings,
} from "./codevalancheDesktopSettings.ts"

export function buildCodevalancheDesktopProviderReadinessEntries(
  settings: CodevalancheDesktopSettings,
  runtimeProviderStatuses: readonly CodevalancheDesktopRuntimeProviderStatus[],
): ReadonlyArray<CodevalancheDesktopProviderSettings> {
  const providers = [...settings.providers]
  const providerIds = new Set(providers.map((provider) => provider.providerId))
  for (const runtimeStatus of runtimeProviderStatuses) {
    if (
      isCodevalancheDesktopAccountLoginRuntimeProvider(runtimeStatus.providerId) &&
      getCodevalancheDesktopAiProviderDefinition(runtimeStatus.providerId) &&
      !providerIds.has(runtimeStatus.providerId)
    ) {
      providers.push({ providerId: runtimeStatus.providerId, enabled: false })
      providerIds.add(runtimeStatus.providerId)
    }
  }
  return providers
}

function isCodevalancheDesktopAccountLoginRuntimeProvider(providerId: string): boolean {
  return providerId === "codex" || providerId === "anthropic-cli" || providerId === "zai-plan"
}

const CODEVALANCHE_DESKTOP_ACCOUNT_SIGN_IN_MESSAGES: Readonly<Record<string, string>> = {
  codex: "Sign in to Codex with your OpenAI account before using this provider.",
  "anthropic-cli": "Sign in to Claude Code before using this provider.",
  "zai-plan": "Install ZCode and sign in to Z.ai Coding Plan before using this provider.",
}

export function getCodevalancheDesktopRuntimeProviderStatus(
  providerId: string,
  runtimeProviderStatuses: readonly CodevalancheDesktopRuntimeProviderStatus[],
): CodevalancheDesktopRuntimeProviderStatus | null {
  const explicit = runtimeProviderStatuses.find((status) => status.providerId === providerId)
  if (explicit) return explicit
  // Account providers fail closed when unprobed: the synthesized entry is a
  // needs-auth denial, never evidence of an account.
  const signInMessage = CODEVALANCHE_DESKTOP_ACCOUNT_SIGN_IN_MESSAGES[providerId]
  if (signInMessage !== undefined) {
    const connection = buildCodevalancheProviderConnectionNeedsAuth({
      providerId,
      authMode: null,
      remediation: signInMessage,
    })
    return {
      providerId,
      // Projected from the union so the synthesized denial cannot drift from it.
      status: projectCodevalancheProviderConnectionStatusToRuntimeStatusWord(connection),
      message: signInMessage,
      authMode: null,
      connection,
    }
  }
  return null
}
