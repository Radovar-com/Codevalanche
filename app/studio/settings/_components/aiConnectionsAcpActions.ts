import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheAcpManagementRequest } from "../../../../lib/desktop/codevalancheDesktopAcpManagement.ts"
import { codevalancheAcpAllowedAuthenticationMethods } from "../../../../lib/desktop/codevalancheAcpAuthPolicy.ts"
import type { AiConnectionsAction, AiConnectionsResult } from "./aiConnectionsUiContracts.ts"

export function buildAiConnectionsAcpActions(entry: CodevalancheConfiguredConnection,
  operate: (request: CodevalancheAcpManagementRequest) => Promise<AiConnectionsResult>): readonly AiConnectionsAction[] {
  if (entry.kind !== "external_agent" || entry.configurationRevision === null) return []
  const target = { connectionId: entry.connectionId, expectedRevision: entry.configurationRevision }
  const enabled = entry.stateVector.policy.state !== "disabled"
  const actions: AiConnectionsAction[] = [
    { id: "rename", connectionId: entry.connectionId, label: { key: "settings.aiConnections.rename" }, applies: "next_run", input: "label", initialValue: entry.label,
      run: label => operate({ ...target, action: "configure", changes: { label } }) },
    { id: enabled ? "disable" : "enable", connectionId: entry.connectionId, applies: "next_run", input: "none",
      label: { key: enabled ? "settings.aiConnections.disableNewRuns" : "settings.aiConnections.enableNewRuns" },
      run: () => operate({ ...target, action: "configure", changes: { enabledForNewRuns: !enabled } }) },
    { id: "detach", connectionId: entry.connectionId, applies: "next_run", input: "none", label: { key: "settings.aiConnections.delete" },
      confirmation: { title: { key: "settings.aiConnections.deleteTitle" }, body: { key: "settings.aiConnections.deleteSubscriptionBody" } },
      run: () => operate({ ...target, action: "detach" }) },
  ]
  if (entry.externalAgent?.canInitialize && entry.stateVector.install.state !== "preparing") actions.push({
    id: "probe", connectionId: entry.connectionId, applies: "now", input: "none", purpose: "verify", label: { key: "settings.aiConnections.verify" },
    verificationEffects: ["network"], run: () => operate({ ...target, action: "probe" }),
  })
  if (entry.externalAgent?.canInitialize && entry.stateVector.install.state !== "preparing") {
    const reported = new Set(entry.externalAgent.authenticationMethods ?? [])
    const methods = entry.externalAgent.agentId === "dedicated:opencode"
      ? codevalancheAcpAllowedAuthenticationMethods(entry.externalAgent.agentId, [...reported].map(id => ({ id })))
      : codevalancheAcpAllowedAuthenticationMethods(entry.externalAgent.agentId)
    for (const methodId of methods) {
      if (!reported.has(methodId)) continue
      actions.push({ id: "authenticate", connectionId: entry.connectionId, applies: "now", input: "none", purpose: "verify",
        label: { key: "settings.aiConnections.signIn" }, run: () => operate({ ...target, action: "authenticate", methodId }) })
    }
  }
  return actions
}
