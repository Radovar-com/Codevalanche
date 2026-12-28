import type { CODEVALANCHE_ACP_API_KEY_PROVIDERS } from "./codevalancheAcpAuthPolicy.ts"

type CredentialReference = { connectionId: string; providerId: (typeof CODEVALANCHE_ACP_API_KEY_PROVIDERS)[number] }
type Common = { requestId: string; agentId: string; label: string }

/** What Settings asks for when it sets an agent up. The app checks it (`acp_setup/flow.rs`). */
export type CodevalancheAcpSetupRequest =
  | Common & { kind: "registry" }
  | Omit<Common, "agentId"> & { kind: "dedicated"; agentId: "grok-build" | "opencode" | "pi" | "muse" | "kimi-code" | "antigravity"
    credential?: CredentialReference; nativeProviderId?: "openai" | "github-copilot" }
  | Common & { kind: "manual"; command: string; args: string[]; environment: Record<string, string>; credential?: CredentialReference }
