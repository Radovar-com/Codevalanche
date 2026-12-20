import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { CodevalancheConnectionsRuntimeAuthority } from "../lib/desktop/codevalancheConnectionsRuntimeBindings.ts"
import { isCodevalancheConnectionRunEnvironmentCurrent } from "../lib/desktop/codevalancheConnectionsRunCredentials.ts"
const module = await import(new URL("../lib/desktop/codevalancheAcpEnvironment.ts", import.meta.url).href).catch(error => {
  if (error.code === "ERR_MODULE_NOT_FOUND") return null
  throw error
})

test("generic ACP agents never receive the person's provider keys, vendor settings or other credentials; ordinary variables and the managed profile remain", () => {
  assert.ok(module)
  const withheld = { OPENAI_API_KEY: "own", ANTHROPIC_API_KEY: "own", GEMINI_API_KEY: "own", XAI_API_KEY: "own", GOOGLE_API_KEY: "own",
    GITHUB_TOKEN: "own", gh_token: "own", AWS_ACCESS_KEY_ID: "own", AWS_SECRET_ACCESS_KEY: "own", AWS_SESSION_TOKEN: "own",
    AZURE_CLIENT_SECRET: "own", AZURE_STORAGE_CONNECTION_STRING: "own", AZURE_OPENAI_API_KEY: "own", GOOGLE_APPLICATION_CREDENTIALS: "own",
    HF_TOKEN: "own", NPM_TOKEN: "own", CREATOR_DESKTOP_UPDATE_TOKEN: "own", MY_SERVICE_API_KEY: "own", Some_Token: "own",
    DATABASE_PASSWORD: "own", WEBHOOK_SECRET: "own", CURSOR_CONFIG_DIR: "foreign", OPENCODE_CONFIG: "foreign", NODE_COMPILE_CACHE: "foreign" }
  const kept = { PATH: "C:\\Windows\\System32", SystemRoot: "C:\\Windows", AZURE_CONFIG_DIR_HINT: "ordinary", TOKENIZER_NAME: "ordinary", CUSTOM_TOOL_VALUE: "literal" }
  const home = path.resolve(".dev-profile", "own-acp-home")
  const env = module.createCodevalancheAcpEnvironment({ source: { ...withheld, ...kept, HOME: "foreign" }, home, platform: "win32" })
  for (const name of Object.keys(withheld)) assert.equal(Object.keys(env).some(key => key.toUpperCase() === name.toUpperCase()), false, name)
  for (const [name, value] of Object.entries(kept)) assert.equal(env[name], value, name)
  assert.equal(env.HOME, home); assert.equal(env.USERPROFILE, home); assert.ok(env.APPDATA.startsWith(home + path.sep))
})

test("ACP retains the person's terminal variables while stripping forbidden subscription credentials and owning its profile", () => {
  assert.ok(module, "ACP needs the shipped auth/environment policy")
  const source = { GITHUB_TOKEN: "synthetic-own-terminal-value", ANTHROPIC_API_KEY: "synthetic-own-key", ANTHROPIC_OAUTH_TOKEN: "forbidden", Anthropic_Auth_Token: "forbidden",
    CLAUDE_CODE_OAUTH_TOKEN: "forbidden", GEMINI_CLI_HOME: "foreign", CLAUDE_CONFIG_DIR: "foreign", GOOGLE_APPLICATION_CREDENTIALS: "foreign",
    CODEVALANCHE_UPDATE_TOKEN: "private-app-value", NODE_OPTIONS: "--import=foreign", HOME: "foreign", USERPROFILE: "foreign" }
  const home = path.resolve(".dev-profile", "own-acp-home"), env = module.createCodevalancheAcpEnvironment({ source, home })
  for (const key of Object.keys(env)) assert.equal(/ANTHROPIC_(?:OAUTH|AUTH)_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|GEMINI_CLI_HOME|CLAUDE_CONFIG_DIR|GOOGLE_APPLICATION_CREDENTIALS|CODEVALANCHE_UPDATE_TOKEN|NODE_OPTIONS/iu.test(key), false)
  assert.equal(env.GITHUB_TOKEN, undefined); assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.HOME, home); assert.equal(env.USERPROFILE, home)
  assert.ok(env.APPDATA.startsWith(home + path.sep)); assert.ok(env.XDG_CONFIG_HOME.startsWith(home + path.sep))
  assert.equal(source.HOME, "foreign")
})

test("structured settings remain literal; policy/profile overrides cannot reintroduce forbidden credentials", () => {
  assert.ok(module)
  const home = path.resolve(".dev-profile", "own-acp-home")
  assert.equal(module.createCodevalancheAcpEnvironment({ source: {}, home, overrides: { CUSTOM_SETTING: "literal ; $(not evaluated)" } }).CUSTOM_SETTING, "literal ; $(not evaluated)")
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "anthropic_oauth_token", "NODE_OPTIONS", "HOME", "USERPROFILE", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    assert.throws(() => module.createCodevalancheAcpEnvironment({ source: {}, home, overrides: { [name]: "forbidden" } }), { message: "acp_environment_override_forbidden" })
  }
})

test("ACP selects the exact saved key through existing custody without changing defaults or the source environment", () => {
  const authority = new CodevalancheConnectionsRuntimeAuthority(), incarnationId = authority.apply({ operation: "challenge" }).incarnationId
  const ids = ["cvconn_57d36edf-742f-4a59-a2ef-0de53e3ca266", "cvconn_460f0293-0f42-411b-befa-fd8cc7269928",
    "cvconn_5bc546ff-d8d0-4281-8b0b-f030cf26a371", "cvconn_5bc546ff-d8d0-4281-8b0b-f030cf26a372"]
  const providers = ["openai", "openai", "groq", "openrouter"] as const
  const connections = ids.map((connectionId, index) => ({ connectionId, providerId: providers[index], credentialValue: "synthetic-key-" + index, runConfig: {},
    activation: { activationId: "activation-" + index, connectionId, configRevision: 1, credentialRef: { credentialId: "credential-" + index, version: "v1" },
      storeEpoch: "own-store", policyId: "codevalanche-api-key", policyRevision: 1, enabledForNewRuns: true } }))
  assert.equal(authority.apply({ operation: "snapshot", incarnationId, storeEpoch: "own-store", storeRevision: 1, legacyDefaults: { openai: ids[0] }, connections }).ok, true)
  const source = { OPENAI_API_KEY: "ambient-key", DEEPSEEK_API_KEY: "other-key", GITHUB_TOKEN: "terminal-value" }, home = path.resolve(".dev-profile", "own-acp-home")
  const build = (index: number) => module.createCodevalancheAcpEnvironment({ source, home, credential: { connectionId: ids[index], providerId: "openai" }, authority })
  const first = build(0), second = build(1)
  assert.equal(first.OPENAI_API_KEY, "synthetic-key-0"); assert.equal(second.OPENAI_API_KEY, "synthetic-key-1")
  assert.equal(second.DEEPSEEK_API_KEY, undefined); assert.equal(second.GITHUB_TOKEN, undefined)
  assert.equal(source.OPENAI_API_KEY, "ambient-key")
  for (const index of [2, 3]) {
    assert.ok(authority.capture({ connectionId: ids[index], providerId: providers[index] }), "custody exists and is healthy independently of ACP eligibility")
    assert.equal(module.codevalancheAcpCredentialBindingAvailable({ credentialConnectionId: ids[index], credentialProviderId: providers[index] }, authority), false)
    assert.throws(() => module.createCodevalancheAcpEnvironment({ source, home, credential: { connectionId: ids[index], providerId: providers[index] }, authority }), { message: "acp_key_binding_unqualified" })
  }
  assert.equal(authority.apply({ operation: "fence", incarnationId, storeEpoch: "own-store", connectionId: ids[0], mutationId: "rotate-first", expectedActivationId: "activation-0" }).ok, true)
  assert.equal(isCodevalancheConnectionRunEnvironmentCurrent(first), false)
  assert.equal(isCodevalancheConnectionRunEnvironmentCurrent(second), true)
  assert.throws(() => build(0))
  assert.throws(() => module.createCodevalancheAcpEnvironment({ source, home, credential: { connectionId: ids[1], providerId: "anthropic" }, authority }))
})
