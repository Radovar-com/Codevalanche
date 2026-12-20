import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { ClaudeCliModelIdValidationError } from "../lib/desktop/claudeCliInvocationIdentity.ts"

import {
  createDefaultCodevalancheDesktopSettings,
  migrateCodevalancheDesktopSettings,
  normalizeCodevalancheDesktopProviderSettings,
  redactCodevalancheDesktopSettings,
  resolveCodevalancheDesktopDefaultModel,
  resolveCodevalancheDesktopDefaultProvider,
  validateCodevalancheDesktopSettings,
  evaluateCodevalancheDesktopProviderReadiness,
  listCodevalancheDesktopProviderReadiness,
  exportCodevalancheDesktopSettingsForBackup,
  parseCodevalancheDesktopSettingsBackup,
  mergeCodevalancheDesktopSettingsBackup,
  summarizeCodevalancheDesktopSettingsChanges,
  createDefaultCodevalancheDesktopProfileSettings,
  normalizeCodevalancheDesktopProfileSettings,
} from "../lib/desktop/codevalancheDesktopSettings.ts"
import { executeCodevalancheDesktopSettingsPut } from "../compat/motor-node/workspace-activity-git/codevalancheDesktopSettingsApiContract.mts"
import { listPublishedCodevalancheDesktopProviderRemovals } from "../lib/desktop/settings/codevalancheDesktopSettingsChanges.ts"

import type { CodevalancheDesktopSettings } from "../lib/desktop/codevalancheDesktopSettings.ts"

// ---------------------------------------------------------------------------
// createDefaultCodevalancheDesktopSettings
// ---------------------------------------------------------------------------

test("default settings include local AI providers (creator-local, lmstudio, openai-compatible-local)", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  const providerIds = settings.providers.map((p) => p.providerId)

  assert.ok(providerIds.includes("creator-local"), "creator-local should be present")
  assert.ok(providerIds.includes("lmstudio"), "lmstudio should be present")
  assert.ok(providerIds.includes("openai-compatible-local"), "openai-compatible-local should be present")
})

test("default settings have local providers enabled", () => {
  const settings = createDefaultCodevalancheDesktopSettings()

  for (const pid of ["creator-local", "lmstudio", "openai-compatible-local"]) {
    const p = settings.providers.find((x) => x.providerId === pid)
    assert.ok(p, `${pid} should exist`)
    assert.equal(p!.enabled, true, `${pid} should be enabled by default`)
  }
})

test("default settings do not include raw API keys on any provider", () => {
  const settings = createDefaultCodevalancheDesktopSettings()

  for (const p of settings.providers) {
    // The type system prevents this, but we cast to check defensively.
    const raw = p as unknown as Record<string, unknown>
    assert.ok(!("apiKey" in raw), `${p.providerId} must not have an apiKey field`)
    assert.ok(!("secret" in raw), `${p.providerId} must not have a secret field`)
    assert.ok(!("token" in raw), `${p.providerId} must not have a token field`)
  }
})

test("default settings include remote providers (disabled by default)", () => {
  const settings = createDefaultCodevalancheDesktopSettings()

  for (const pid of ["openai", "anthropic", "gemini", "deepseek", "grok"]) {
    const p = settings.providers.find((x) => x.providerId === pid)
    assert.ok(p, `${pid} should be present`)
    assert.equal(p!.enabled, false, `${pid} should be disabled by default`)
  }
})

/**
 * The EXACT version, not merely "a string".
 *
 * Measured 2026-09-02: replacing the constant with "defect-not-a-semver" left
 * this test green, because a truthiness check cannot tell a version from a
 * typo. The value seals the settings file a later build reads to decide
 * whether it may load the owner's preferences at all, so an unnoticed change
 * is a silent compatibility break.
 */
test("default settings carry the exact supported schema version", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  assert.equal(settings.schemaVersion, "1.0.0")
  assert.match(settings.schemaVersion, /^\d+\.\d+\.\d+$/u)
  // And it is a version the product's own validator accepts, so the constant
  // and the rule that reads it cannot drift apart.
  assert.deepEqual(validateCodevalancheDesktopSettings(settings).errors ?? [], [])
  assert.equal(validateCodevalancheDesktopSettings(settings).valid, true)
  // A blank version is refused, so the check above is not vacuous.
  const blank = validateCodevalancheDesktopSettings({ ...settings, schemaVersion: "   " })
  assert.equal(blank.valid, false)
  assert.ok(blank.errors?.some((message) => message.includes("schemaVersion")), JSON.stringify(blank))
})

test("default settings do not expose a universal workspace permission preference", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  assert.equal(Object.hasOwn(settings, "permissions"), false)
})

test("default settings include profile preferences", () => {
  const settings = createDefaultCodevalancheDesktopSettings()

  assert.deepEqual(settings.profile, createDefaultCodevalancheDesktopProfileSettings())
})

test("profile settings normalize partial values", () => {
  // Absent input normalizes to exactly the defaults, whatever fields the
  // profile shape currently has. The literal that used to stand here was
  // written before handle, avatarColorToken and avatarUsesInitials existed and
  // went red for three fields that are correctly present.
  assert.deepEqual(
    normalizeCodevalancheDesktopProfileSettings(undefined),
    createDefaultCodevalancheDesktopProfileSettings(),
  )

  // Every field is present, so a new one cannot appear undeclared.
  assert.deepEqual(
    Object.keys(normalizeCodevalancheDesktopProfileSettings(undefined)).sort(),
    ["accountProfiles", "avatarColorToken", "avatarImageDataUrl", "avatarInitials", "avatarUsesInitials", "fullName", "guestAdoptionPolicy", "handle"],
  )

  // What normalization DOES, on top of the defaults: it trims, it derives the
  // initials from the punctuated input, and it drops the retired legacy keys
  // instead of migrating them.
  const normalized = normalizeCodevalancheDesktopProfileSettings({
    fullName: "  Morgan Iris Example  ",
    preferredName: "  Maintainer  ",
    avatarInitials: " m.i. ",
    avatarImageDataUrl: "data:image/png;base64,aGVsbG8=",
    // Legacy persisted values are intentionally retired rather than migrated.
    instructions: "  Verify before answering.  ",
  } as Record<string, unknown>)
  assert.deepEqual(normalized, {
    ...createDefaultCodevalancheDesktopProfileSettings(),
    fullName: "Morgan Iris Example",
    avatarInitials: "MI",
    avatarImageDataUrl: "data:image/png;base64,aGVsbG8=",
  })
  assert.equal(Object.hasOwn(normalized, "preferredName"), false)
  assert.equal(Object.hasOwn(normalized, "instructions"), false)
})

// ---------------------------------------------------------------------------
// normalizeCodevalancheDesktopProviderSettings
// ---------------------------------------------------------------------------

test("provider settings refuse unsafe Claude model pins before trimming their original selection", () => {
  for (const pinnedModelId of [
    "claude:--dangerously-skip-permissions", "anthropic-cli:-x", "claude:future model",
    " claude:claude-opus-5", "claude:claude-opus-5 ", "claude:claude-opus-5\r\n", "claude:future\u0000model",
    "--dangerously-skip-permissions", "-x", "claude-opus-5 ",
  ]) {
    assert.throws(() => normalizeCodevalancheDesktopProviderSettings({ providerId: "claude-cli", enabled: true, pinnedModelId }),
      ClaudeCliModelIdValidationError, JSON.stringify(pinnedModelId))
  }
  const pinnedModelId = "claude:Future_Model.v6:build-20261006+Case"
  assert.equal(normalizeCodevalancheDesktopProviderSettings({ providerId: "claude-cli", enabled: true, pinnedModelId }).pinnedModelId,
    pinnedModelId)
  assert.equal(normalizeCodevalancheDesktopProviderSettings({ providerId: "openai", enabled: true, pinnedModelId: " openai:gpt-5.6 " }).pinnedModelId,
    "openai:gpt-5.6")
  assert.equal(normalizeCodevalancheDesktopProviderSettings({ providerId: "claude-cli", enabled: true, pinnedModelId: "" }).pinnedModelId,
    undefined)
  assert.equal(normalizeCodevalancheDesktopProviderSettings({ providerId: "claude-cli", enabled: true, pinnedModelId: " auto " }).pinnedModelId,
    "auto")
})

test("normalizeCodevalancheDesktopProviderSettings accepts a valid provider input", () => {
  const result = normalizeCodevalancheDesktopProviderSettings({
    providerId: "creator-local",
    enabled: true,
  })
  assert.equal(result.providerId, "creator-local")
  assert.equal(result.enabled, true)
  assert.equal(result.secretRef, undefined)
})

test("normalizeCodevalancheDesktopProviderSettings strips raw apiKey field", () => {
  const result = normalizeCodevalancheDesktopProviderSettings({
    providerId: "openai",
    enabled: true,
    apiKey: "sk-secret-raw-key",
  } as Record<string, unknown>)

  const raw = result as unknown as Record<string, unknown>
  assert.ok(!("apiKey" in raw), "apiKey must be stripped during normalization")
})

test("normalizeCodevalancheDesktopProviderSettings preserves a valid secretRef", () => {
  const result = normalizeCodevalancheDesktopProviderSettings({
    providerId: "openai",
    enabled: true,
    secretRef: { secretName: "openai_api_key" },
  })
  assert.ok(result.secretRef !== undefined)
  assert.equal(result.secretRef!.secretName, "openai_api_key")
})

test("normalizeCodevalancheDesktopProviderSettings rejects secretRef with empty secretName", () => {
  const result = normalizeCodevalancheDesktopProviderSettings({
    providerId: "openai",
    enabled: true,
    secretRef: { secretName: "   " },
  })
  assert.equal(result.secretRef, undefined)
})

// ---------------------------------------------------------------------------
// redactCodevalancheDesktopSettings
// ---------------------------------------------------------------------------

test("redaction removes no data for a properly typed settings object", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  const redacted = redactCodevalancheDesktopSettings(settings)

  // All providers should still be present.
  assert.equal(redacted.providers.length, settings.providers.length)
})

test("redaction preserves secretRef (it contains only logical names, not values)", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      {
        providerId: "openai",
        enabled: true,
        secretRef: { secretName: "openai_api_key" },
      },
    ],
  }

  const redacted = redactCodevalancheDesktopSettings(settings)
  const openai = redacted.providers.find((p) => p.providerId === "openai")
  assert.ok(openai?.secretRef !== undefined, "secretRef should be preserved")
  assert.equal(openai!.secretRef!.secretName, "openai_api_key")
})

test("redacted settings never expose raw secret-like fields", () => {
  // Simulate a settings object that somehow had raw secrets injected via cast.
  const corrupt = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      {
        providerId: "openai",
        enabled: true,
        apiKey: "sk-raw-value-should-be-stripped",
        secret: "another-raw-secret",
      },
    ],
  } as unknown as CodevalancheDesktopSettings

  const redacted = redactCodevalancheDesktopSettings(corrupt)
  const p = redacted.providers[0] as unknown as Record<string, unknown>
  assert.ok(!("apiKey" in p), "apiKey must not appear in redacted output")
  assert.ok(!("secret" in p), "secret must not appear in redacted output")
})

// ---------------------------------------------------------------------------
// validateCodevalancheDesktopSettings
// ---------------------------------------------------------------------------

test("validation passes for default settings", () => {
  const result = validateCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings())
  assert.equal(result.valid, true)
})

test("local provider can be enabled without a secretRef", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "creator-local", enabled: true },
    ],
  }
  const result = validateCodevalancheDesktopSettings(settings)
  assert.equal(result.valid, true)
})

test("remote enabled provider without secretRef fails validation", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      // No secretRef despite being enabled.
      { providerId: "openai", enabled: true },
    ],
  }
  const result = validateCodevalancheDesktopSettings(settings)
  assert.equal(result.valid, false)
  assert.ok(!result.valid && result.errors.some((e) => e.includes("openai") && e.includes("secretRef")))
})

test("remote enabled provider with secretRef passes validation", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      {
        providerId: "openai",
        enabled: true,
        secretRef: { secretName: "openai_api_key" },
      },
    ],
  }
  const result = validateCodevalancheDesktopSettings(settings)
  assert.equal(result.valid, true)
})

test("local provider endpoint overrides must stay on localhost or loopback", () => {
  const safeSettings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "lmstudio", enabled: true, baseUrlOverride: "http://127.0.0.1:1234/v1" },
      { providerId: "openai-compatible-local", enabled: true, baseUrlOverride: "http://localhost:8080/v1" },
    ],
  }
  assert.equal(validateCodevalancheDesktopSettings(safeSettings).valid, true)

  for (const [providerId, baseUrlOverride] of [
    ["creator-local", "http://169.254.169.254/latest/meta-data"],
    ["openai-compatible-local", "http://127.example.test/v1"],
    ["lmstudio", "http://127.0.0.1.evil.test/v1"],
    ["lmstudio", "http://[::ffff:127.0.0.1]:1234/v1"],
  ] as const) {
    const unsafeSettings: CodevalancheDesktopSettings = {
      ...createDefaultCodevalancheDesktopSettings(),
      providers: [
        { providerId, enabled: true, baseUrlOverride },
      ],
    }
    const result = validateCodevalancheDesktopSettings(unsafeSettings)
    assert.equal(result.valid, false, `${baseUrlOverride} must be rejected`)
    assert.ok(!result.valid && result.errors.some((error) => error.includes("loopback")))
  }
})

test("remote provider endpoint overrides still allow https API hosts", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      {
        providerId: "openai",
        enabled: true,
        secretRef: { secretName: "openai_api_key" },
        baseUrlOverride: "https://api.openai.com/v1",
      },
    ],
  }
  assert.equal(validateCodevalancheDesktopSettings(settings).valid, true)
})

test("validation accepts unknown providers only while they remain disabled", () => {
  const disabledSettings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "totally-unknown-provider", enabled: false },
    ],
  }
  assert.equal(validateCodevalancheDesktopSettings(disabledSettings).valid, true)

  const enabledResult = validateCodevalancheDesktopSettings({
    ...disabledSettings,
    providers: [{ providerId: "totally-unknown-provider", enabled: true }],
  })
  assert.equal(enabledResult.valid, false)
  assert.ok(!enabledResult.valid && enabledResult.errors.some((e) => e.includes("totally-unknown-provider")))
})

test("duplicate providerId is rejected by validation", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "creator-local", enabled: true },
      { providerId: "creator-local", enabled: false },
    ],
  }
  const result = validateCodevalancheDesktopSettings(settings)
  assert.equal(result.valid, false)
  assert.ok(!result.valid && result.errors.some((e) => e.toLowerCase().includes("duplicate")))
})

// ---------------------------------------------------------------------------
// resolveCodevalancheDesktopDefaultProvider
// ---------------------------------------------------------------------------

test("default provider resolution prefers a remote provider", () => {
  const settingsRemotePresent: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "creator-local", enabled: true },
      { providerId: "openai", enabled: true, secretRef: { secretName: "openai_api_key" } },
    ],
  }
  // Remote wins when no explicit default is configured.
  const provider = resolveCodevalancheDesktopDefaultProvider(settingsRemotePresent)
  assert.equal(provider, "openai")
})

test("default provider resolution falls back to local if no remote is enabled", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "creator-local", enabled: true },
    ],
  }
  const provider = resolveCodevalancheDesktopDefaultProvider(settings)
  assert.equal(provider, "creator-local")
})

test("explicit defaultProviderId is honoured when the provider is enabled", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    defaultProviderId: "lmstudio",
    providers: [
      { providerId: "creator-local", enabled: true },
      { providerId: "lmstudio", enabled: true },
      { providerId: "openai", enabled: true, secretRef: { secretName: "openai_api_key" } },
    ],
  }
  const provider = resolveCodevalancheDesktopDefaultProvider(settings)
  assert.equal(provider, "lmstudio")
})

test("local fallback follows canonical preference order (creator-local > lmstudio > openai-compatible-local)", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "openai-compatible-local", enabled: true },
      { providerId: "lmstudio", enabled: true },
    ],
  }
  // lmstudio comes before openai-compatible-local in preference order.
  const provider = resolveCodevalancheDesktopDefaultProvider(settings)
  assert.equal(provider, "lmstudio")
})

// ---------------------------------------------------------------------------
// resolveCodevalancheDesktopDefaultModel
// ---------------------------------------------------------------------------

test("resolveCodevalancheDesktopDefaultModel returns local-auto placeholder for a local provider", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "creator-local", enabled: true },
    ],
  }
  const model = resolveCodevalancheDesktopDefaultModel(settings)
  assert.equal(model, "creator-local:local-auto")
})

test("resolveCodevalancheDesktopDefaultModel returns null when no provider is found", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [],
  }
  const model = resolveCodevalancheDesktopDefaultModel(settings)
  assert.equal(model, null)
})

test("resolveCodevalancheDesktopDefaultModel honours explicit defaultModelId", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    defaultModelId: "creator-local:llama3:8b",
    providers: [
      { providerId: "creator-local", enabled: true },
    ],
  }
  const model = resolveCodevalancheDesktopDefaultModel(settings)
  assert.equal(model, "creator-local:llama3:8b")
})

test("resolveCodevalancheDesktopDefaultModel returns null for an enabled remote provider (no static default)", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      {
        providerId: "openai",
        enabled: true,
        secretRef: { secretName: "openai_api_key" },
      },
    ],
  }
  const model = resolveCodevalancheDesktopDefaultModel(settings)
  assert.equal(model, null)
})

test("resolveCodevalancheDesktopDefaultModel respects pinnedModelId on the resolved provider", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "creator-local", enabled: true, pinnedModelId: "creator-local:mistral:7b" },
    ],
  }
  const model = resolveCodevalancheDesktopDefaultModel(settings)
  assert.equal(model, "creator-local:mistral:7b")
})

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

test("evaluateCodevalancheDesktopProviderReadiness requires live status for an enabled local provider", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  const withoutRuntime = evaluateCodevalancheDesktopProviderReadiness(settings, "creator-local")
  const withRuntime = evaluateCodevalancheDesktopProviderReadiness(settings, "creator-local", [{
    providerId: "creator-local",
    status: "ready",
    message: "A concrete Codevalanche Local model is available.",
    authMode: null,
  }])

  assert.equal(withoutRuntime.status, "unavailable")
  assert.equal(withRuntime.status, "ready")
  assert.equal(withRuntime.isLocal, true)
  assert.equal(withRuntime.requiresSecret, false)
  assert.ok(withRuntime.message.length > 0)
})

test("evaluateCodevalancheDesktopProviderReadiness returns 'disabled' for a disabled provider", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  const readiness = evaluateCodevalancheDesktopProviderReadiness(settings, "openai")
  
  assert.equal(readiness.status, "disabled")
  assert.equal(readiness.isLocal, false)
  assert.equal(readiness.requiresSecret, true)
  assert.ok(readiness.message.length > 0)
})

test("evaluateCodevalancheDesktopProviderReadiness returns 'missing_secret' for an enabled remote provider without a secretRef", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "openai", enabled: true },
    ],
  }
  const readiness = evaluateCodevalancheDesktopProviderReadiness(settings, "openai")
  
  assert.equal(readiness.status, "missing_secret")
  assert.equal(readiness.isLocal, false)
  assert.equal(readiness.requiresSecret, true)
  assert.ok(readiness.message.length > 0)
})

test("evaluateCodevalancheDesktopProviderReadiness requires live runtime evidence beyond a secretRef", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "openai", enabled: true, secretRef: { secretName: "openai_api_key" } },
    ],
  }
  const withoutRuntime = evaluateCodevalancheDesktopProviderReadiness(settings, "openai")
  const withRuntime = evaluateCodevalancheDesktopProviderReadiness(settings, "openai", [{
    providerId: "openai",
    status: "ready",
    message: "OpenAI credential is loaded in the current runtime.",
    authMode: "api_key",
  }])

  assert.equal(withoutRuntime.status, "unavailable")
  assert.equal(withRuntime.status, "ready")
  assert.equal(withRuntime.isLocal, false)
  assert.equal(withRuntime.requiresSecret, true)
  assert.ok(withRuntime.message.length > 0)
})

test("evaluateCodevalancheDesktopProviderReadiness returns 'unknown_provider' for an unknown provider", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  const readiness = evaluateCodevalancheDesktopProviderReadiness(settings, "some-fake-provider")
  
  assert.equal(readiness.status, "unknown_provider")
  assert.equal(readiness.isLocal, false)
  assert.equal(readiness.requiresSecret, false)
  assert.ok(readiness.message.length > 0)
})

test("listCodevalancheDesktopProviderReadiness returns all configured providers", () => {
  const settings = createDefaultCodevalancheDesktopSettings()
  const list = listCodevalancheDesktopProviderReadiness(settings)
  
  assert.equal(list.length, settings.providers.length)
  
  // Every item must have a non-empty message string
  for (const item of list) {
    assert.ok(typeof item.message === "string" && item.message.length > 0)
    assert.ok(item.providerId)
    assert.ok(item.label)
    assert.ok(item.status)
  }
})

// ---------------------------------------------------------------------------
// Backup & Restore
// ---------------------------------------------------------------------------

test("exportCodevalancheDesktopSettingsForBackup returns pretty JSON string without raw secrets", () => {
  const corrupt = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      {
        providerId: "openai",
        enabled: true,
        apiKey: "sk-raw-key",
      },
    ],
  } as unknown as CodevalancheDesktopSettings
  
  const jsonText = exportCodevalancheDesktopSettingsForBackup(corrupt)
  
  assert.ok(jsonText.includes("\n"), "should be pretty-printed")
  assert.ok(!jsonText.includes("sk-raw-key"), "should be redacted")
  assert.ok(jsonText.includes('"schemaVersion"'))
})

test("parseCodevalancheDesktopSettingsBackup parses valid backup successfully", () => {
  const valid = createDefaultCodevalancheDesktopSettings()
  const jsonText = JSON.stringify(valid)
  
  const result = parseCodevalancheDesktopSettingsBackup(jsonText)
  
  assert.equal(result.ok, true)
  assert.ok(result.settings)
  assert.equal(result.settings?.schemaVersion, "1.0.0")
})

test("unsupported settings schema versions cannot be imported or validated as current", () => {
  for (const schemaVersion of ["999.0.0", "1.1.0", "1.0.1", "0.9.0", "1", "1.0.0-preview"]) {
    const settings = { ...createDefaultCodevalancheDesktopSettings(), schemaVersion, futurePolicy: { enabled: true } }
    assert.equal(validateCodevalancheDesktopSettings(settings).valid, false, schemaVersion)
    const result = parseCodevalancheDesktopSettingsBackup(JSON.stringify(settings))
    assert.equal(result.ok, false, schemaVersion)
    assert.equal(result.settings, null)
    assert.match(result.error ?? "", /schemaVersion/)
  }
})

test("parseCodevalancheDesktopSettingsBackup fails gracefully on malformed JSON without throwing", () => {
  const result = parseCodevalancheDesktopSettingsBackup("{ bad json")
  
  assert.equal(result.ok, false)
  assert.equal(result.settings, null)
  assert.ok(typeof result.error === "string")
})

test("parseCodevalancheDesktopSettingsBackup fails on invalid settings without throwing", () => {
  const invalid = {
    ...createDefaultCodevalancheDesktopSettings(),
    schemaVersion: "",
  }
  const result = parseCodevalancheDesktopSettingsBackup(JSON.stringify(invalid))
  
  assert.equal(result.ok, false)
  assert.equal(result.settings, null)
  assert.ok(typeof result.error === "string" && result.error.includes("schemaVersion"))
})

test("mergeCodevalancheDesktopSettingsBackup preserves existing secretRef when imported provider omits it", () => {
  const currentSettings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "openai", enabled: true, secretRef: { secretName: "openai_key_existing" } }
    ]
  }
  
  const importedSettings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "openai", enabled: false } // No secretRef
    ]
  }
  
  const merged = mergeCodevalancheDesktopSettingsBackup(currentSettings, importedSettings)
  const openai = merged.providers.find(p => p.providerId === "openai")
  
  assert.ok(openai)
  assert.equal(openai?.enabled, false, "imported enabled state should override")
  assert.ok(openai?.secretRef, "existing secretRef should be preserved")
  assert.equal(openai?.secretRef?.secretName, "openai_key_existing")
})

test("mergeCodevalancheDesktopSettingsBackup applies overrides and new provider fields", () => {
  const currentSettings = createDefaultCodevalancheDesktopSettings()
  const importedSettings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    defaultModelId: "lmstudio:custom-model",
    providers: [
      { providerId: "lmstudio", enabled: true, pinnedModelId: "lmstudio:custom-model" }
    ]
  }
  
  const merged = mergeCodevalancheDesktopSettingsBackup(currentSettings, importedSettings)
  
  assert.equal(merged.defaultModelId, "lmstudio:custom-model")
  
  const lmstudio = merged.providers.find(p => p.providerId === "lmstudio")
  assert.ok(lmstudio)
  assert.equal(lmstudio?.pinnedModelId, "lmstudio:custom-model")
})

test("mergeCodevalancheDesktopSettingsBackup normalizes unsupported providers without re-homing them", () => {
  const currentSettings = createDefaultCodevalancheDesktopSettings()
  const importedSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "legacy-local-runtime", enabled: true, baseUrlOverride: " http://localhost:11540 " },
    ],
  } as CodevalancheDesktopSettings

  const merged = mergeCodevalancheDesktopSettingsBackup(currentSettings, importedSettings)
  const unsupported = merged.providers.find((provider) => provider.providerId === "legacy-local-runtime")
  assert.deepEqual(unsupported, {
    providerId: "legacy-local-runtime",
    enabled: false,
    baseUrlOverride: "http://localhost:11540",
  })
  assert.equal(
    merged.providers.find((provider) => provider.providerId === "creator-local")?.baseUrlOverride,
    undefined,
  )
  assert.equal(validateCodevalancheDesktopSettings(merged).valid, true)
})

test("mergeCodevalancheDesktopSettingsBackup does not duplicate providers", () => {
  const currentSettings = createDefaultCodevalancheDesktopSettings()
  const currentLength = currentSettings.providers.length
  
  const importedSettings = createDefaultCodevalancheDesktopSettings()
  
  const merged = mergeCodevalancheDesktopSettingsBackup(currentSettings, importedSettings)
  
  assert.equal(merged.providers.length, currentLength, "provider count should not increase on merge of same providers")
})

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

test("P4906 SC-006: Settings change-kind publication omits provider_removed", async () => {
  const before = createDefaultCodevalancheDesktopSettings()
  const submitted: CodevalancheDesktopSettings = {
    ...before,
    providers: before.providers.filter((provider) => provider.providerId !== "openai"),
  }
  let persistedText = `${exportCodevalancheDesktopSettingsForBackup(before)}\n`

  const result = await executeCodevalancheDesktopSettingsPut({
    env: {
      CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(process.cwd(), "settings.json"),
    },
    readText: async () => persistedText,
    writeText: async (_filePath, text) => {
      persistedText = text
    },
    body: submitted,
  })

  assert.equal(result.ok, true)
  assert.ok(
    !result.settings.providers.some((provider) => provider.providerId === "openai")
      || listPublishedCodevalancheDesktopProviderRemovals(result.settings).includes("openai"),
  )
})

test("summarizeCodevalancheDesktopSettingsChanges counts correctly", () => {
  const changes: Parameters<typeof summarizeCodevalancheDesktopSettingsChanges>[0] = [
    { kind: "secret_changed", providerId: "openai", message: "Secret reference for provider 'openai' was changed." },
    { kind: "endpoint_changed", providerId: "openai", message: "Endpoint for provider 'openai' was changed." },
    { kind: "provider_disabled", providerId: "creator-local", message: "Provider 'creator-local' was disabled." },
  ]
  const summary = summarizeCodevalancheDesktopSettingsChanges(changes)
  
  assert.equal(summary.changeCount, 3) // secret_changed, endpoint_changed, provider_disabled
  assert.equal(summary.providerChangeCount, 3) // secret_changed, endpoint_changed, provider_disabled
  assert.equal(summary.securitySensitiveChangeCount, 2) // secret_changed, endpoint_changed
  assert.equal(summary.messages.length, 3)
  assert.ok(summary.messages.every(m => typeof m === "string" && m.length > 0))
})

test("migrateCodevalancheDesktopSettings backfills providers missing from a legacy settings file", () => {
  // Simulates a settings file saved before the `zai` provider existed in the
  // default list: the persisted providers array simply lacks the zai entry.
  const legacy = createDefaultCodevalancheDesktopSettings()
  const legacyWithoutZai: typeof legacy = {
    ...legacy,
    providers: legacy.providers.filter((p) => p.providerId !== "zai"),
  }
  assert.equal(
    legacyWithoutZai.providers.some((p) => p.providerId === "zai"),
    false,
    "fixture precondition: zai must be absent before migration",
  )

  const migrated = migrateCodevalancheDesktopSettings(legacyWithoutZai)

  // The missing provider is restored (disabled, no secret) so the Z.ai family
  // card surfaces a connectable API-key row instead of an empty "Off" card.
  const zai = migrated.providers.find((p) => p.providerId === "zai")
  assert.ok(zai, "zai provider is backfilled after migration")
  assert.equal(zai?.enabled, false)
  assert.equal(zai?.secretRef, undefined)
})

test("migrateCodevalancheDesktopSettings preserves existing provider state and is idempotent", () => {
  const base = createDefaultCodevalancheDesktopSettings()
  // A user who already configured openai should keep that state untouched.
  const withOpenai: typeof base = {
    ...base,
    providers: base.providers.map((p) =>
      p.providerId === "openai"
        ? { ...p, enabled: true, secretRef: { secretName: "OPENAI_API_KEY" } }
        : p,
    ),
  }

  const migrated = migrateCodevalancheDesktopSettings(withOpenai)
  const openai = migrated.providers.find((p) => p.providerId === "openai")
  assert.equal(openai?.enabled, true)
  assert.deepEqual(openai?.secretRef, { secretName: "OPENAI_API_KEY" })

  // Running migration again on already-complete settings changes nothing.
  const twice = migrateCodevalancheDesktopSettings(migrated)
  assert.deepEqual(twice.providers, migrated.providers)
})

function settingsPayloadWithProviders(
  providers: CodevalancheDesktopSettings["providers"],
  overrides: Partial<CodevalancheDesktopSettings> = {},
): CodevalancheDesktopSettings {
  return {
    ...createDefaultCodevalancheDesktopSettings(),
    ...overrides,
    providers,
  }
}

test("settings parse canonicalizes claude-cli while preserving future providers as inert records", () => {
  const parsed = parseCodevalancheDesktopSettingsBackup(JSON.stringify(settingsPayloadWithProviders([
    {
      providerId: " claude-cli ",
      enabled: true,
      pinnedModelId: "claude:claude-sonnet-5",
    },
    {
      providerId: " future-ai ",
      enabled: true,
      baseUrlOverride: "https://future.example/v1",
      pinnedModelId: "future-ai:model-1",
      secretRef: { secretName: "future_token", version: "v2" },
      apiKey: "raw-secret-must-not-survive",
      token: "raw-token-must-not-survive",
    } as CodevalancheDesktopSettings["providers"][number],
  ])))

  assert.equal(parsed.ok, true)
  const claude = parsed.settings?.providers.find((provider) => provider.providerId === "anthropic-cli")
  assert.equal(claude?.enabled, true)
  assert.equal(claude?.pinnedModelId, "claude:claude-sonnet-5")

  const future = parsed.settings?.providers.find((provider) => provider.providerId === "future-ai")
  assert.deepEqual(future, {
    providerId: "future-ai",
    enabled: false,
    secretRef: { secretName: "future_token", version: "v2" },
    baseUrlOverride: "https://future.example/v1",
    pinnedModelId: "future-ai:model-1",
  })
  assert.doesNotMatch(JSON.stringify(parsed.settings), /raw-secret-must-not-survive|raw-token-must-not-survive/)
})

test("settings upcast still rejects malformed safe provider fields", () => {
  for (const malformedProvider of [
    { providerId: "future-ai", enabled: false, secretRef: { secretName: "" } },
    { providerId: "future-ai", enabled: false, baseUrlOverride: 42 },
    { providerId: "future-ai", enabled: false, pinnedModelId: { id: "future-ai:model" } },
    { providerId: "future-ai", enabled: false, pinnedModelId: "" },
    { providerId: "future-ai", enabled: false, pinnedModelId: "   " },
    { providerId: "creator-local", enabled: "yes" },
  ]) {
    const parsed = parseCodevalancheDesktopSettingsBackup(JSON.stringify(
      settingsPayloadWithProviders([malformedProvider as never]),
    ))
    assert.equal(parsed.ok, false)
  }
})

test("prototype property names survive as inert unknown provider/default identities", () => {
  for (const prototypeKey of ["constructor", "__proto__", "toString"]) {
    const parsed = parseCodevalancheDesktopSettingsBackup(JSON.stringify(settingsPayloadWithProviders([{
      providerId: prototypeKey,
      enabled: true,
      pinnedModelId: `${prototypeKey}:model-1`,
    }], {
      defaultProviderId: prototypeKey,
      defaultModelId: `${prototypeKey}:model-1`,
    })))

    assert.equal(parsed.ok, true)
    assert.equal(parsed.settings?.defaultProviderId, prototypeKey)
    assert.deepEqual(parsed.settings?.providers.find((provider) => provider.providerId === prototypeKey), {
      providerId: prototypeKey,
      enabled: false,
      pinnedModelId: `${prototypeKey}:model-1`,
    })
    assert.equal(resolveCodevalancheDesktopDefaultProvider(parsed.settings!), null)
    assert.equal(resolveCodevalancheDesktopDefaultModel(parsed.settings!), null)
  }
})

test("an explicit canonical provider row wins over its alias in either array order", () => {
  const canonical = {
    providerId: "anthropic-cli",
    enabled: true,
    pinnedModelId: "claude:canonical-model",
  } as const
  const alias = {
    providerId: "claude-cli",
    enabled: false,
    pinnedModelId: "claude:alias-model",
  } as const

  for (const providers of [[alias, canonical], [canonical, alias]]) {
    const parsed = parseCodevalancheDesktopSettingsBackup(JSON.stringify(settingsPayloadWithProviders(providers)))
    assert.equal(parsed.ok, true)
    const rows = parsed.settings?.providers.filter((provider) => provider.providerId === "anthropic-cli") ?? []
    assert.deepEqual(rows, [canonical])
  }
})

test("unknown qualified models and explicit unknown provider defaults survive without becoming executable", () => {
  const settings = settingsPayloadWithProviders([
    { providerId: "creator-local", enabled: true },
    {
      providerId: "future-ai",
      enabled: true,
      pinnedModelId: "future-ai:future-model",
    },
  ], {
    defaultProviderId: "future-ai",
    defaultModelId: "future-ai:future-model",
    localAiRoleDefaults: {
      coder: "future-ai:future-coder",
      architect: "another-future:architect",
      quick: "future-ai:quick",
      product: "another-future:product",
      vision: "future-ai:vision",
    },
  })

  const parsed = parseCodevalancheDesktopSettingsBackup(JSON.stringify(settings))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.settings?.defaultProviderId, "future-ai")
  assert.equal(parsed.settings?.defaultModelId, "future-ai:future-model")
  // Unknown-QUALIFIED models under a known role survive inert; an unknown ROLE
  // does not. `vision` is the descoped role, so a backup written before the
  // descope drops that one key and keeps everything else — this is the whole
  // migration path, which is why the fixture still carries it.
  const persistedRoleDefaults = settings.localAiRoleDefaults as Record<string, string>
  assert.equal(persistedRoleDefaults.vision, "future-ai:vision")
  assert.deepEqual(
    parsed.settings?.localAiRoleDefaults,
    Object.fromEntries(Object.entries(persistedRoleDefaults).filter(([role]) => role !== "vision")),
  )
  assert.equal(
    parsed.settings?.providers.find((provider) => provider.providerId === "future-ai")?.pinnedModelId,
    "future-ai:future-model",
  )
  assert.equal(resolveCodevalancheDesktopDefaultProvider(parsed.settings!), null)
  assert.equal(resolveCodevalancheDesktopDefaultModel(parsed.settings!), null)
})

test("merge canonicalizes before keying and gives canonical rows precedence over aliases", () => {
  const canonical = {
    providerId: "anthropic-cli",
    enabled: true,
    pinnedModelId: "claude:canonical-model",
  } as const
  const alias = {
    providerId: "claude-cli",
    enabled: false,
    pinnedModelId: "claude:alias-model",
  } as const

  const cases = [
    [settingsPayloadWithProviders([canonical]), settingsPayloadWithProviders([alias], { defaultProviderId: "claude-cli" })],
    [settingsPayloadWithProviders([alias]), settingsPayloadWithProviders([canonical], { defaultProviderId: "anthropic-cli" })],
  ] as const

  for (const [current, imported] of cases) {
    const merged = mergeCodevalancheDesktopSettingsBackup(current, imported)
    const rows = merged.providers.filter((provider) => provider.providerId === "anthropic-cli")
    assert.deepEqual(rows, [canonical])
    assert.equal(merged.defaultProviderId, "anthropic-cli")
  }
})

test("merge retains inert unknown rows and every unknown-qualified model field", () => {
  const current = settingsPayloadWithProviders([{
    providerId: "future-ai",
    enabled: true,
    pinnedModelId: "future-ai:pinned",
  }], {
    defaultProviderId: "future-ai",
    localAiRoleDefaults: {
      coder: "future-ai:coder",
      architect: "future-ai:architect",
      quick: "future-ai:quick",
      product: "future-ai:product",
      vision: "future-ai:vision",
    },
  })
  const imported = settingsPayloadWithProviders([{ providerId: "openai", enabled: false }], {
    defaultProviderId: "future-ai",
    localAiRoleDefaults: current.localAiRoleDefaults,
  })

  const merged = mergeCodevalancheDesktopSettingsBackup(current, imported)
  assert.deepEqual(merged.providers.find((provider) => provider.providerId === "future-ai"), {
    providerId: "future-ai",
    enabled: false,
    pinnedModelId: "future-ai:pinned",
  })
  assert.equal(merged.defaultProviderId, "future-ai")
  // Same rule as the parse case: unknown-qualified models survive, the descoped
  // `vision` ROLE key does not.
  const mergedInputRoleDefaults = current.localAiRoleDefaults as Record<string, string>
  assert.equal(mergedInputRoleDefaults.vision, "future-ai:vision")
  assert.deepEqual(
    merged.localAiRoleDefaults,
    Object.fromEntries(Object.entries(mergedInputRoleDefaults).filter(([role]) => role !== "vision")),
  )
})

// ---------------------------------------------------------------------------
// Typed connection union emitted alongside the readiness enum
// ---------------------------------------------------------------------------

test("readiness attaches the typed connection union on every branch", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "openai", enabled: true, secretRef: { secretName: "openai_api_key" } },
      { providerId: "anthropic", enabled: true },
      { providerId: "gemini", enabled: false },
    ],
  }

  // Absent runtime evidence: the enum keeps its historical "unavailable" word
  // while the union states the truth precisely — unknown, granting nothing.
  const absent = evaluateCodevalancheDesktopProviderReadiness(settings, "openai")
  assert.equal(absent.status, "unavailable")
  assert.deepEqual(absent.connection, {
    kind: "checking",
    providerId: "openai",
    reason: "no-evidence",
  })

  const ready = evaluateCodevalancheDesktopProviderReadiness(settings, "openai", [{
    providerId: "openai",
    status: "ready",
    message: "OpenAI credential is loaded.",
    authMode: "api_key",
    capabilities: { textChat: true, externalAgent: false },
  }])
  assert.equal(ready.status, "ready")
  assert.equal(ready.connection?.kind, "runnable")

  const missingSecret = evaluateCodevalancheDesktopProviderReadiness(settings, "anthropic")
  assert.equal(missingSecret.status, "missing_secret")
  assert.equal(missingSecret.connection?.kind, "needs-auth")

  const disabled = evaluateCodevalancheDesktopProviderReadiness(settings, "gemini")
  assert.equal(disabled.status, "disabled")
  assert.equal(disabled.connection?.kind, "disabled")

  const unknown = evaluateCodevalancheDesktopProviderReadiness(settings, "acme-cloud")
  assert.equal(unknown.status, "unknown_provider")
  assert.equal(unknown.connection?.kind, "unknown-driver")
})

test("readiness lets an attached union deny beyond a legacy ready but never grant beyond it", () => {
  const settings: CodevalancheDesktopSettings = {
    ...createDefaultCodevalancheDesktopSettings(),
    providers: [
      { providerId: "openai", enabled: true, secretRef: { secretName: "openai_api_key" } },
    ],
  }

  // Stale is not authority: legacy "ready" with an attached stale arm is not ready.
  const staleAttached = evaluateCodevalancheDesktopProviderReadiness(settings, "openai", [{
    providerId: "openai",
    status: "ready",
    message: "OpenAI credential is loaded.",
    authMode: "api_key",
    connection: {
      kind: "stale",
      providerId: "openai",
      detail: "Codevalanche Desktop credential authority is stale or revoked.",
    },
  }])
  assert.notEqual(staleAttached.status, "ready")
  assert.equal(staleAttached.connection?.kind, "stale")

  // A forged runnable next to a non-ready legacy status stays denied.
  const forged = evaluateCodevalancheDesktopProviderReadiness(settings, "openai", [{
    providerId: "openai",
    status: "not_signed_in",
    message: "The API credential is not loaded.",
    authMode: null,
    connection: {
      kind: "runnable",
      providerId: "openai",
      authMode: "api_key",
      capabilities: { textChat: true, externalAgent: true },
      detail: "Forged grant.",
    },
  }])
  assert.notEqual(forged.status, "ready")
  assert.equal(forged.connection?.kind, "unavailable")
})
