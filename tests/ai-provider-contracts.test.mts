import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_PROVIDER_DRIVER_IDS } from "../lib/ai/providerIdentity.ts"
import {
  CodevalancheModelChoiceError,
  CodevalancheProviderInstanceError,
  buildCodevalancheModelChoice,
  classifyCodevalancheModelSelection,
  isCodevalancheAutoModelSentinel,
  readCodevalancheModelSelectionDriverId,
  type CodevalancheAccountIdentity,
  type CodevalancheProviderInstance,
  type CodevalancheProviderInstanceIdentity,
} from "../lib/ai/codevalancheProviderContracts.ts"
import {
  deriveCodevalancheProviderConnection,
  deriveCodevalancheProviderInstance,
} from "../lib/ai/codevalancheProviderConnectionDerivation.ts"

type ProviderInstanceDerivationContract = (
  identity: CodevalancheProviderInstanceIdentity,
) => CodevalancheProviderInstance

const providerInstanceDerivationContract: ProviderInstanceDerivationContract =
  deriveCodevalancheProviderInstance

// ---------------------------------------------------------------------------
// ModelSelection: the canonical parse contract.
//
// The repository currently reaches this decision at ~59 separate call sites
// with four incompatible error semantics (null, typed throw, the string
// "unknown", and a tagged union). The contract below is the tagged union,
// because every other semantic is derivable from it while the reverse is not.
// ---------------------------------------------------------------------------

test("a qualified id splits at the first colon and keeps the suffix byte-for-byte", () => {
  const selection = classifyCodevalancheModelSelection("creator-local:qwen2.5:0.5b")
  assert.equal(selection.kind, "qualified")
  if (selection.kind !== "qualified") return
  assert.equal(selection.driverId, "creator-local")
  // Splitting at the last colon, or normalising the suffix, breaks every
  // locally discovered Ollama tag. These ids are persisted in settings.
  assert.equal(selection.modelId, "qwen2.5:0.5b")
  assert.equal(selection.qualifiedId, "creator-local:qwen2.5:0.5b")
})

test("model suffix case is preserved because local runtimes treat ids as case-sensitive", () => {
  const selection = classifyCodevalancheModelSelection("lmstudio:Qwen2.5-Coder-7B-Instruct")
  assert.equal(selection.kind, "qualified")
  if (selection.kind !== "qualified") return
  assert.equal(selection.modelId, "Qwen2.5-Coder-7B-Instruct")
})

test("the driver prefix is matched case-insensitively", () => {
  // Resolves the split-brain between resolveCodevalancheModelProviderDriverId
  // (case-sensitive) and stripCodevalancheModelProviderPrefix (case-insensitive),
  // which disagree today on this exact input inside one file. The
  // case-insensitive reading is the one already pinned for the claude alias
  // and already used by resolveTextModelProviderId.
  for (const raw of ["openai:gpt-5.4", "OpenAI:gpt-5.4", "OPENAI:gpt-5.4"]) {
    const selection = classifyCodevalancheModelSelection(raw)
    assert.equal(selection.kind, "qualified", raw)
    if (selection.kind !== "qualified") continue
    assert.equal(selection.driverId, "openai", raw)
    assert.equal(selection.modelId, "gpt-5.4", raw)
  }
})

test("the qualified id is renormalised onto the canonical driver spelling", () => {
  const selection = classifyCodevalancheModelSelection("CLAUDE:claude-sonnet-5")
  assert.equal(selection.kind, "qualified")
  if (selection.kind !== "qualified") return
  assert.equal(selection.driverId, "anthropic-cli")
  assert.equal(selection.qualifiedId, "anthropic-cli:claude-sonnet-5")
})

test("the claude model prefix and the claude-cli persisted alias both reach anthropic-cli", () => {
  const fromModelPrefix = classifyCodevalancheModelSelection("claude:claude-opus-4-7")
  assert.equal(readCodevalancheModelSelectionDriverId(fromModelPrefix), "anthropic-cli")
  const fromPersistedAlias = classifyCodevalancheModelSelection("claude-cli:claude-opus-4-7")
  assert.equal(readCodevalancheModelSelectionDriverId(fromPersistedAlias), "anthropic-cli")
})

test("a bare id is unqualified rather than a fabricated provider", () => {
  // Ledger rows persist denamespaced model ids alongside a separate provider
  // column, so a bare id is a real and legitimate shape. Treating the whole
  // string as a provider id is the defect this arm exists to prevent.
  const selection = classifyCodevalancheModelSelection("claude-sonnet-5")
  assert.equal(selection.kind, "unqualified")
  if (selection.kind !== "unqualified") return
  assert.equal(selection.raw, "claude-sonnet-5")
  assert.equal(readCodevalancheModelSelectionDriverId(selection), null)
})

test("an unregistered prefix is reported as unknown, never coerced to a driver", () => {
  const selection = classifyCodevalancheModelSelection("acme:some-model")
  assert.equal(selection.kind, "unknown-prefix")
  if (selection.kind !== "unknown-prefix") return
  assert.equal(selection.prefix, "acme")
  assert.equal(selection.raw, "acme:some-model")
  assert.equal(readCodevalancheModelSelectionDriverId(selection), null)
})

test("a registered prefix with an empty suffix is not a usable selection", () => {
  // resolveAuthoritativeBillingMode already refuses this shape. Classifying it
  // as qualified would hand billing an empty model id.
  const selection = classifyCodevalancheModelSelection("codex:")
  assert.equal(selection.kind, "empty-model")
  if (selection.kind !== "empty-model") return
  assert.equal(selection.driverId, "codex")
  assert.equal(readCodevalancheModelSelectionDriverId(selection), null)
})

test("both auto sentinels are recognised and neither names a driver", () => {
  for (const sentinel of ["auto", "codevalanche-auto"] as const) {
    const selection = classifyCodevalancheModelSelection(sentinel)
    assert.equal(selection.kind, "auto", sentinel)
    if (selection.kind !== "auto") continue
    assert.equal(selection.sentinel, sentinel)
    assert.equal(readCodevalancheModelSelectionDriverId(selection), null, sentinel)
    assert.equal(isCodevalancheAutoModelSentinel(sentinel), true, sentinel)
  }
  assert.equal(isCodevalancheAutoModelSentinel("openai:gpt-5.4"), false)
})

test("classification is total over hostile input", () => {
  for (const raw of ["", "   ", ":", "::", ":leading", "  openai:gpt-5.4  "]) {
    const selection = classifyCodevalancheModelSelection(raw)
    assert.ok(typeof selection.kind === "string" && selection.kind.length > 0, JSON.stringify(raw))
  }
  // A leading colon has no prefix to register, so it cannot be qualified.
  assert.equal(classifyCodevalancheModelSelection(":leading").kind, "unknown-prefix")
  // Surrounding whitespace is not a different selection.
  const trimmed = classifyCodevalancheModelSelection("  openai:gpt-5.4  ")
  assert.equal(trimmed.kind, "qualified")
  if (trimmed.kind !== "qualified") return
  assert.equal(trimmed.modelId, "gpt-5.4")
})

test("every registered driver id round-trips through its own qualified form", () => {
  for (const driverId of CODEVALANCHE_PROVIDER_DRIVER_IDS) {
    const selection = classifyCodevalancheModelSelection(`${driverId}:some-model`)
    assert.equal(selection.kind, "qualified", driverId)
    assert.equal(readCodevalancheModelSelectionDriverId(selection), driverId, driverId)
  }
})

// ---------------------------------------------------------------------------
// Connection identity.
//
// A connection names which configured account a run is bound to. It grants no
// authority and selects no executor; both of those remain where they are.
// ---------------------------------------------------------------------------

test("a remote account instance binds provider:model without changing the legacy wire", () => {
  const primary = providerInstanceDerivationContract({
    driverId: "openai",
    binding: { kind: "account", accountRef: "acct_primary" },
  })
  const secondary = providerInstanceDerivationContract({
    driverId: "openai",
    binding: { kind: "account", accountRef: "acct_secondary" },
  })
  assert.notEqual(primary.providerInstanceId, secondary.providerInstanceId)
  assert.match(primary.providerInstanceId, /^[0-9a-f]{32}$/)
  assert.equal(primary.providerInstanceId.includes("openai"), false)
  assert.equal(primary.providerInstanceId.includes("acct_primary"), false)

  const choice = buildCodevalancheModelChoice({
    providerInstance: primary,
    selection: classifyCodevalancheModelSelection("openai:gpt-5.4"),
  })
  assert.deepEqual(choice, {
    connectionId: primary.providerInstanceId,
    driverId: "openai",
    modelId: "gpt-5.4",
  })
  assert.deepEqual(Object.keys(choice).sort(), ["connectionId", "driverId", "modelId"])
})

test("local endpoint instances stay distinct and preserve suffix bytes", () => {
  const first = providerInstanceDerivationContract({
    driverId: "openai-compatible-local",
    binding: { kind: "endpoint", endpointRef: "loopback-runtime-a" },
  })
  const second = providerInstanceDerivationContract({
    driverId: "openai-compatible-local",
    binding: { kind: "endpoint", endpointRef: "loopback-runtime-b" },
  })
  assert.notEqual(first.providerInstanceId, second.providerInstanceId)

  const choice = buildCodevalancheModelChoice({
    providerInstance: first,
    selection: classifyCodevalancheModelSelection(
      "openai-compatible-local:Qwen2.5:Coder",
    ),
  })
  assert.equal(choice.connectionId, first.providerInstanceId)
  assert.equal(choice.driverId, "openai-compatible-local")
  assert.equal(choice.modelId, "Qwen2.5:Coder")
  assert.equal(Object.hasOwn(choice, "providerInstance"), false)
  assert.equal(Object.hasOwn(choice, "binding"), false)
})

test("account and endpoint bindings use separate hash domains", () => {
  const accountInstance = providerInstanceDerivationContract({
    driverId: "openai-compatible-local",
    binding: { kind: "account", accountRef: "shared-ref" },
  })
  const endpointInstance = providerInstanceDerivationContract({
    driverId: "openai-compatible-local",
    binding: { kind: "endpoint", endpointRef: "shared-ref" },
  })
  assert.notEqual(accountInstance.providerInstanceId, endpointInstance.providerInstanceId)
})

test("endpoint references are opaque bytes and an empty reference is a typed refusal", () => {
  const exact = providerInstanceDerivationContract({
    driverId: "openai-compatible-local",
    binding: { kind: "endpoint", endpointRef: "loopback-runtime-a" },
  })
  const padded = providerInstanceDerivationContract({
    driverId: "openai-compatible-local",
    binding: { kind: "endpoint", endpointRef: " loopback-runtime-a " },
  })
  assert.notEqual(exact.providerInstanceId, padded.providerInstanceId)
  assert.throws(
    () => providerInstanceDerivationContract({
      driverId: "openai-compatible-local",
      binding: { kind: "endpoint", endpointRef: "   " },
    }),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheProviderInstanceError)
      assert.equal(error.code, "endpoint_ref_empty")
      return true
    },
  )
})

test("provider instance binding validation is fail-closed for hostile runtime values", () => {
  assert.throws(
    () => providerInstanceDerivationContract({
      driverId: "openai",
      binding: { kind: "mystery", endpointRef: "opaque-endpoint" },
    } as never),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheProviderInstanceError)
      assert.equal(error.code, "binding_kind_invalid")
      return true
    },
  )

  for (const accountRef of [123, undefined, { ref: "acct" }]) {
    assert.throws(
      () => providerInstanceDerivationContract({
        driverId: "openai",
        binding: { kind: "account", accountRef },
      } as never),
      (error: unknown) => {
        assert.ok(error instanceof CodevalancheProviderInstanceError)
        assert.equal(error.code, "account_ref_invalid")
        return true
      },
      `invalid accountRef ${String(accountRef)}`,
    )
  }

  for (const endpointRef of [123, undefined, { ref: "loopback" }]) {
    assert.throws(
      () => providerInstanceDerivationContract({
        driverId: "openai-compatible-local",
        binding: { kind: "endpoint", endpointRef },
      } as never),
      (error: unknown) => {
        assert.ok(error instanceof CodevalancheProviderInstanceError)
        assert.equal(error.code, "endpoint_ref_invalid")
        return true
      },
      `invalid endpointRef ${String(endpointRef)}`,
    )
  }
})

test("provider instance derivation reconstructs canonical bindings without hostile extra fields", () => {
  const account = providerInstanceDerivationContract({
    driverId: "openai",
    binding: {
      kind: "account",
      accountRef: "acct_primary",
      credentialScope: "must-not-propagate",
      accessToken: "must-not-propagate",
    },
  } as never)
  const endpoint = providerInstanceDerivationContract({
    driverId: "openai-compatible-local",
    binding: {
      kind: "endpoint",
      endpointRef: " loopback-runtime-a ",
      authorization: "must-not-propagate",
    },
  } as never)

  assert.deepEqual(account.binding, { kind: "account", accountRef: "acct_primary" })
  assert.deepEqual(endpoint.binding, {
    kind: "endpoint",
    endpointRef: " loopback-runtime-a ",
  })
  assert.deepEqual(Object.keys(account.binding).sort(), ["accountRef", "kind"])
  assert.deepEqual(Object.keys(endpoint.binding).sort(), ["endpointRef", "kind"])
  assert.equal(JSON.stringify(account).includes("must-not-propagate"), false)
  assert.equal(JSON.stringify(endpoint).includes("must-not-propagate"), false)
})

test("model choice target is an XOR with typed both and neither refusals", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  const selection = classifyCodevalancheModelSelection("codex:gpt-5.5")
  assert.throws(
    () => buildCodevalancheModelChoice({
      connection,
      providerInstance: {
        providerInstanceId: connection.connectionId,
        driverId: connection.driverId,
      },
      selection,
    } as never),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheModelChoiceError)
      assert.equal(error.code, "target_ambiguous")
      return true
    },
  )
  assert.throws(
    () => buildCodevalancheModelChoice({ selection } as never),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheModelChoiceError)
      assert.equal(error.code, "target_missing")
      return true
    },
  )
})

function account(overrides: Partial<CodevalancheAccountIdentity> = {}): CodevalancheAccountIdentity {
  return {
    driverId: "codex",
    accountRef: "acct_alpha",
    credentialScope: "scope-1",
    ...overrides,
  }
}

test("a connection id is stable for the same account", () => {
  const first = deriveCodevalancheProviderConnection(account())
  const second = deriveCodevalancheProviderConnection(account())
  assert.equal(first.connectionId, second.connectionId)
  assert.equal(first.connectionId, "95ea49f37526e7f887ee9469bf539c2a")
  assert.equal(first.driverId, "codex")
})

test("a connection id survives credential rotation on the same account", () => {
  // Rotation must invalidate a cached session, but it must not make the
  // connection look like a different account. Those are separate questions and
  // credentialScope answers only the first.
  const before = deriveCodevalancheProviderConnection(account({ credentialScope: "scope-1" }))
  const after = deriveCodevalancheProviderConnection(account({ credentialScope: "scope-2" }))
  assert.equal(before.connectionId, after.connectionId)
})

test("different accounts on one driver get different connection ids", () => {
  const alpha = deriveCodevalancheProviderConnection(account({ accountRef: "acct_alpha" }))
  const beta = deriveCodevalancheProviderConnection(account({ accountRef: "acct_beta" }))
  assert.notEqual(alpha.connectionId, beta.connectionId)
})

test("the same account name on different drivers does not collide", () => {
  const codex = deriveCodevalancheProviderConnection(account({ driverId: "codex" }))
  const anthropic = deriveCodevalancheProviderConnection(account({ driverId: "anthropic-cli" }))
  assert.notEqual(codex.connectionId, anthropic.connectionId)
})

test("a driver that cannot name an account still yields one stable connection", () => {
  const first = deriveCodevalancheProviderConnection(account({ accountRef: null }))
  const second = deriveCodevalancheProviderConnection(account({ accountRef: null }))
  assert.equal(first.connectionId, second.connectionId)
  assert.notEqual(first.connectionId, deriveCodevalancheProviderConnection(account()).connectionId)
})

test("a connection id is opaque, so nothing can parse an executor out of it", () => {
  // The moment a connection id is splittable into a driver, it becomes a
  // registry that picks the executor. Keeping it opaque is what prevents that.
  const connection = deriveCodevalancheProviderConnection(account())
  assert.ok(!connection.connectionId.includes("codex"))
  assert.ok(!connection.connectionId.includes("acct_alpha"))
  assert.ok(!connection.connectionId.includes(":"))
  assert.ok(/^[0-9a-f]{32}$/.test(connection.connectionId))
})

test("the driver is carried by the connection record, not recovered from the id", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  assert.equal(connection.driverId, "codex")
  assert.equal(connection.account.accountRef, "acct_alpha")
})

test("an account identity carries no token, refresh token or secret path", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  const keys = Object.keys(connection.account).sort()
  assert.deepEqual(keys, ["accountRef", "credentialScope", "driverId"])
  const serialised = JSON.stringify(connection)
  for (const forbidden of ["token", "secret", "password", "bearer", "sk-", "refresh"]) {
    assert.ok(!serialised.toLowerCase().includes(forbidden), forbidden)
  }
})

test("the contract permits several connections per driver without choosing between them", () => {
  const connections = ["acct_alpha", "acct_beta", "acct_gamma"].map((accountRef) =>
    deriveCodevalancheProviderConnection(account({ accountRef })),
  )
  const ids = new Set(connections.map((connection) => connection.connectionId))
  assert.equal(ids.size, 3)
  // There is deliberately no "pick the active one" export: selecting between
  // connections is a later decision with its own authority, not a contract.
  assert.equal(connections.every((connection) => connection.driverId === "codex"), true)
})

// ---------------------------------------------------------------------------
// The operational choice: connection + model + options.
//
// A choice NAMES the run input a caller resolved: which connection, which
// model, which per-run options. It grants nothing, owns nothing and carries no
// secret; authority and execution remain with their existing owners.
// ---------------------------------------------------------------------------

test("a choice binds a connection to a qualified selection and names the run input", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  const selection = classifyCodevalancheModelSelection("codex:gpt-5.5")
  const choice = buildCodevalancheModelChoice({ connection, selection })
  assert.deepEqual(choice, {
    connectionId: connection.connectionId,
    driverId: "codex",
    modelId: "gpt-5.5",
  })
  // No options were named, so no options key exists: the choice must survive
  // JSON byte-for-byte, and an undefined-valued key would not.
  assert.equal(Object.hasOwn(choice, "options"), false)
})

test("the choice keeps the model suffix byte-for-byte, colons and case included", () => {
  const connection = deriveCodevalancheProviderConnection(account({ driverId: "creator-local" }))
  const selection = classifyCodevalancheModelSelection("creator-local:Qwen2.5:0.5B")
  const choice = buildCodevalancheModelChoice({ connection, selection })
  assert.equal(choice.modelId, "Qwen2.5:0.5B")
  assert.equal(choice.driverId, "creator-local")
})

test("options are carried opaquely when the caller names them", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  const selection = classifyCodevalancheModelSelection("codex:gpt-5.5")
  const options = { reasoningEffort: "high" }
  const choice = buildCodevalancheModelChoice({ connection, selection, options })
  assert.deepEqual(choice.options, { reasoningEffort: "high" })
})

test("a driver mismatch between connection and selection is a typed refusal", () => {
  const connection = deriveCodevalancheProviderConnection(account({ driverId: "anthropic-cli" }))
  const selection = classifyCodevalancheModelSelection("codex:gpt-5.5")
  assert.throws(
    () => buildCodevalancheModelChoice({ connection, selection }),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheModelChoiceError)
      assert.equal(error.code, "driver_mismatch")
      assert.match(error.message, /codevalanche_model_choice_driver_mismatch/)
      return true
    },
  )
})

test("a selection that names no model cannot become a choice", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  for (const raw of ["auto", "codevalanche-auto", "claude-sonnet-5", "acme:some-model", "codex:", ""]) {
    assert.throws(
      () => buildCodevalancheModelChoice({ connection, selection: classifyCodevalancheModelSelection(raw) }),
      (error: unknown) => {
        assert.ok(error instanceof CodevalancheModelChoiceError, raw)
        assert.equal(error.code, "selection_not_qualified", raw)
        return true
      },
      raw,
    )
  }
})

test("a choice is plain JSON data and survives a round-trip unchanged", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  const selection = classifyCodevalancheModelSelection("codex:gpt-5.5")
  const bare = buildCodevalancheModelChoice({ connection, selection })
  assert.deepStrictEqual(JSON.parse(JSON.stringify(bare)), bare)
  const withOptions = buildCodevalancheModelChoice({
    connection,
    selection,
    options: { reasoningEffort: "high", sandbox: true },
  })
  assert.deepStrictEqual(JSON.parse(JSON.stringify(withOptions)), withOptions)
})

test("a choice grants nothing: no account, no scope, no secret travels with it", () => {
  const connection = deriveCodevalancheProviderConnection(account())
  const choice = buildCodevalancheModelChoice({
    connection,
    selection: classifyCodevalancheModelSelection("codex:gpt-5.5"),
  })
  assert.deepEqual(Object.keys(choice).sort(), ["connectionId", "driverId", "modelId"])
  const serialized = JSON.stringify(choice).toLowerCase()
  for (const forbidden of ["token", "secret", "credentialscope", "accountref", "acct_alpha"]) {
    assert.ok(!serialized.includes(forbidden), forbidden)
  }
})
