import type { ReactNode } from "react"
import type { CodevalancheConfiguredConnection, CodevalancheConfiguredConnectionInventory } from "@/lib/ai/codevalancheConfiguredConnections"
import type { CodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"
import type { CodevalancheProviderOfficialActionFamily } from "./codevalancheProviderOfficialActions"
import type { CODEVALANCHE_ACP_API_KEY_PROVIDERS } from "@/lib/desktop/codevalancheAcpAuthPolicy"
import type { CodevalancheConnectionConfigPatch } from "@/lib/ai/codevalancheConnectionsContracts"

export type AiConnectionId = CodevalancheConfiguredConnection["connectionId"]
export type AiConnectionsAcpCredentialOption = Readonly<{ connectionId: AiConnectionId; providerId: typeof CODEVALANCHE_ACP_API_KEY_PROVIDERS[number]; label: string }>
type AiConnectionsCategory = "agents" | "api_key" | "local" | "sign_in"
export type AiConnectionsResult = Readonly<{
  state: "completed" | "pending" | "cancelled" | "failed"
  connectionId: AiConnectionId | null
  operationId: string
  message?: CodevalancheSettingsMessage
}>
type AiConnectionsActionBase = Readonly<{
  id: string
  connectionId: AiConnectionId
  label: CodevalancheSettingsMessage
  applies: "next_run" | "now"
  providerDisabled?: boolean
  purpose?: "verify" | "manage"
  verificationEffects?: readonly ("network" | "inference")[]
  description?: CodevalancheSettingsMessage
  confirmation?: { title: CodevalancheSettingsMessage; body: CodevalancheSettingsMessage }
}>
export type AiConnectionsAction = AiConnectionsActionBase & (
  | { input: "none"; run: () => Promise<AiConnectionsResult> }
  | { input: "label"; initialValue: string; run: (label: string) => Promise<AiConnectionsResult> }
  | { input: "secret"; run: (secret: string) => Promise<AiConnectionsResult> }
  | { input: "endpoint"; initialValue: string; publicCloud?: true; /** The saved key stays with its address: a new address asks for its own key. */ keyForNewEndpoint?: boolean; run: (endpoint: string, secret?: string) => Promise<AiConnectionsResult> }
)
export type AiConnectionsConnectValues =
  | { method: "api_key"; label: string; secret: string; runConfig?: CodevalancheConnectionConfigPatch["runConfig"] }
  | { method: "official_login"; label: string }
  | { method: "local"; label: string; endpoint: string }
  | { method: "acp"; label: string; requestId?: string; manual?: { command: string; args: string[]; environment: Record<string, string>;
    credential?: Pick<AiConnectionsAcpCredentialOption, "connectionId" | "providerId"> };
    dedicated?: { credential?: Pick<AiConnectionsAcpCredentialOption, "connectionId" | "providerId">; nativeProviderId?: string } }
export type AiConnectionsOffer = Readonly<{
  id: string
  driverId: CodevalancheConfiguredConnection["driverId"]
  category: AiConnectionsCategory
  title: string
  description: CodevalancheSettingsMessage
  method: AiConnectionsConnectValues["method"]
  methodLabel?: CodevalancheSettingsMessage
  submitLabel?: CodevalancheSettingsMessage
  /** One plain line shown beside the submit action, e.g. that a third-party program will be installed. */
  submitNotice?: CodevalancheSettingsMessage
  /** Hide for a native primary source which cannot accept an alias. */
  nameField?: false | { maxLength: number }
  endpoint?: string
  requiresEndpoint?: boolean
  existingConnectionIds: readonly AiConnectionId[]
  /** True only when the real connection owner supports another instance. */
  supportsAdditional: boolean
  manualAcp?: true
  dedicatedAgent?: "grok-build" | "opencode" | "pi" | "muse"
  advancedOnly?: boolean
  /** Contextual navigation only; no authentication or connection-state claim. */
  officialHelp?: Readonly<{ familyId: CodevalancheProviderOfficialActionFamily; action: "api_key_help" }>
  connect: (values: AiConnectionsConnectValues) => Promise<AiConnectionsResult>
}>
export type AiConnectionsOperation = Readonly<{
  operationId: string
  connectionId: AiConnectionId | null
  offerId?: string
  phase: "working" | "waiting" | "pending" | "failed" | "cancelled"
  message: CodevalancheSettingsMessage
  cancel?: () => Promise<AiConnectionsResult>
  retry?: () => Promise<AiConnectionsResult>
}>
export type AiConnectionsDisplay = Readonly<{
  providerName: string
  category: AiConnectionsCategory
  accountLabel: string
  methodLabel: string
  environmentLabel: string
  scopeLabel: string
  /** Freshness of the same profile-bound shared answer, never another catalog. */
  catalogFreshness?: "current" | "stale" | "unknown"
  /** The page's first reading of this account's sign-in is under way: its status says "Checking", not "Not observed". */
  checking?: boolean
  programInstalled?: boolean
  advanced: readonly { label: CodevalancheSettingsMessage; value: string }[]
}>
export type AiConnectionsSectionProps = Readonly<{
  inventory: CodevalancheConfiguredConnectionInventory | null
  offers: readonly AiConnectionsOffer[]
  operations: readonly AiConnectionsOperation[]
  describeConnection: (entry: CodevalancheConfiguredConnection) => AiConnectionsDisplay
  actionsForConnection: (entry: CodevalancheConfiguredConnection) => readonly AiConnectionsAction[]
  ordering?: Readonly<{ providerOrder: readonly string[]; onChange: (order: readonly string[]) => Promise<void> }>
  modelsContent?: (entry: CodevalancheConfiguredConnection) => ReactNode
  /** The account's own limits, above its models. */
  limitsContent?: (entry: CodevalancheConfiguredConnection) => ReactNode
  /** The AI's program on this PC, one line under the account's name (#7, 9 Nov 2026). */
  cliContent?: (entry: CodevalancheConfiguredConnection) => ReactNode
  repairContent?: (entry: CodevalancheConfiguredConnection) => ReactNode
  advancedContent?: (entry: CodevalancheConfiguredConnection) => ReactNode
  connectionProofFetch?: typeof fetch
  connectionProofRevision?: (entry: CodevalancheConfiguredConnection) => string
  notice?: CodevalancheSettingsMessage | null
  /** The PC's AI apps page of AI-urile tale (CLI setup, auto-update, saved providers this build cannot run). */
  listFooter?: ReactNode
  /** Favorite models, shown as its own page beside the list. */
  favoritesContent?: ReactNode
  catalogContent?: (input: { search: string; choose: (offer: AiConnectionsOffer) => void }) => ReactNode
  /** Parent deep-link owner may request a configured instance, without changing a run. */
  initialConnectionId?: AiConnectionId | null
  /**
   * Owner, 11 Nov 2026: the models that run on this PC live in "Your AIs" too,
   * on their own side of the page ("Local models"). The page owns which of the
   * models' pages is shown, so its "Download models" button can open the search.
   */
  localContent?: (input: { view: "main" | "discover" | "advanced"; onViewChange: (view: "main" | "discover" | "advanced") => void }) => ReactNode
  /** Parent deep-link owner asks for the local models page (every old "Local models" link). */
  initialView?: "local" | null
}>
