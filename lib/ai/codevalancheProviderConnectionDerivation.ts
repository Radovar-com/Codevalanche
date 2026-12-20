import { createHash } from "node:crypto"

import type {
  CodevalancheAccountIdentity,
  CodevalancheConnectionId,
  CodevalancheProviderInstance,
  CodevalancheProviderInstanceId,
  CodevalancheProviderInstanceIdentity,
  CodevalancheProviderConnection,
} from "./codevalancheProviderContracts.ts"
import { CodevalancheProviderInstanceError } from "./codevalancheProviderContracts.ts"

/**
 * Derive the connection an account belongs to.
 *
 * Lives apart from the contract module on purpose: this is the only consumer
 * of node:crypto in the contract family, and the classifier is imported by
 * client components, whose bundler must never be handed a node builtin. The
 * server-side callers that mint connection ids import this module directly.
 *
 * Keyed on driver and account, deliberately not on `credentialScope`: a token
 * refresh must invalidate a cached session without making the same account look
 * like a different one. Those are separate questions and this answers only the
 * second. Several accounts on one driver each derive their own connection;
 * choosing between them is a later decision with its own authority, so this
 * module exposes no way to make it.
 */
export function deriveCodevalancheProviderInstance(
  identity: CodevalancheProviderInstanceIdentity,
): CodevalancheProviderInstance {
  const bindingValue = (identity as { readonly binding?: unknown }).binding
  if (bindingValue === null || typeof bindingValue !== "object" || Array.isArray(bindingValue)) {
    throw new CodevalancheProviderInstanceError(
      "binding_kind_invalid",
      "A provider instance binding must be an object with a supported kind.",
    )
  }

  const bindingRecord = bindingValue as Record<string, unknown>
  if (bindingRecord.kind === "account") {
    const accountRef = bindingRecord.accountRef
    if (accountRef !== null && typeof accountRef !== "string") {
      throw new CodevalancheProviderInstanceError(
        "account_ref_invalid",
        "An account-bound provider instance requires accountRef to be a string or null.",
      )
    }

    const binding: CodevalancheProviderInstanceIdentity["binding"] = {
      kind: "account",
      accountRef,
    }
    return {
      providerInstanceId: deriveLegacyAccountInstanceId(identity.driverId, accountRef),
      driverId: identity.driverId,
      binding,
    }
  }

  if (bindingRecord.kind !== "endpoint") {
    throw new CodevalancheProviderInstanceError(
      "binding_kind_invalid",
      "A provider instance binding kind must be account or endpoint.",
    )
  }

  const endpointRef = bindingRecord.endpointRef
  if (typeof endpointRef !== "string") {
    throw new CodevalancheProviderInstanceError(
      "endpoint_ref_invalid",
      "An endpoint-bound provider instance requires endpointRef to be a string.",
    )
  }
  if (endpointRef.trim().length === 0) {
    throw new CodevalancheProviderInstanceError(
      "endpoint_ref_empty",
      "An endpoint-bound provider instance requires a non-empty opaque endpoint reference.",
    )
  }

  const binding: CodevalancheProviderInstanceIdentity["binding"] = {
    kind: "endpoint",
    endpointRef,
  }
  const providerInstanceId = createHash("sha256")
    // Storage/wire namespace: keep the pre-rename bytes so existing persisted
    // account, connection, and automation bindings remain resolvable.
    .update("creator-provider-instance/v1")
    .update(" endpoint ")
    .update(identity.driverId)
    .update(" ")
    // Deliberately hash the caller-issued opaque bytes unchanged. Endpoint
    // normalization belongs to the endpoint-policy owner, not identity.
    .update(endpointRef)
    .digest("hex")
    .slice(0, 32) as CodevalancheProviderInstanceId

  return {
    providerInstanceId,
    driverId: identity.driverId,
    binding,
  }
}

function deriveLegacyAccountInstanceId(
  driverId: CodevalancheAccountIdentity["driverId"],
  accountRef: string | null,
): CodevalancheProviderInstanceId {
  return createHash("sha256")
    // Compatibility anchor, not a user-facing product name.
    .update("creator-provider-connection/v1")
    .update(" ")
    .update(driverId)
    .update(" ")
    .update(accountRef === null ? "unnamed" : "named")
    .update(" ")
    .update(accountRef ?? "")
    .digest("hex")
    .slice(0, 32) as CodevalancheProviderInstanceId
}

export function deriveCodevalancheProviderConnection(
  account: CodevalancheAccountIdentity,
): CodevalancheProviderConnection {
  const instance = deriveCodevalancheProviderInstance({
    driverId: account.driverId,
    binding: { kind: "account", accountRef: account.accountRef },
  })
  const connectionId = instance.providerInstanceId as CodevalancheConnectionId

  return { connectionId, driverId: account.driverId, account }
}
