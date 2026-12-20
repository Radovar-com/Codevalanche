# DeepSeek TS/Rust differential corpus

These are **synthetic contract recordings**, copied from existing repository fixtures and extended at explicit boundaries. They are not production traffic, an upstream capture or evidence of a real model turn. `capturedProviderVersions` is empty for that reason.

Provenance of copied payloads:

- `tests/codevalanche-desktop-deepseek-harness-provider.test.mts`: `FakeAcpChild` initialize/session/prompt exchanges, legacy text updates without `sessionUpdate`, `allow-once`/`reject-once`, and the split Romanian UTF-8 regression.
- `tests/local-models/codevalanche-desktop-deepseek-local-harness-wiring.test.mts`: exact one-time options, allow-session degradation, cancelled resolver, no one-time allow, standing reject fallback, concrete tool input and locations, 2,000-character approval preview.
- `tests/local-models/codevalanche-desktop-deepseek-harness-rpc-failure.test.mts`: child-failure/exit/cancellation failAll labels, RPC errors, and model-facing code that must retain its spelling.
- `lib/desktop/codevalancheHarnessEnvironmentPolicy.ts` and `codevalancheDesktopProviderCredentialProvenance.ts`: explicit synthetic environment provenance boundaries; every credential-looking value here is a fixture literal.

The TS oracle evaluates exact current function bodies rather than restating them. It slices `deepseekHarnessExternalAgentProvider.ts` from exported `resolveDeepseekHarnessLocalModelTag` to immediately before exported `CodevalancheDesktopDeepseekHarnessProviderInput`, prepends the exact exported engine-token constant, strips TypeScript with Node's `stripTypeScriptTypes`, and removes only module `export` modifiers. This includes exported env/model/mode/client functions and their unchanged private permission/preview helpers. Importing the complete provider would load unrelated native process, runtime, approval, and workspace modules. Its pure semantic projector and redactors are imported normally.

Environment policy/provenance source is also evaluated unchanged after stripping imports/types/module exports. The requested OS is injected as `process.platform`, because provenance legitimately follows the target OS's alias behavior. Fixture `custody` is reconstructed through exported `markCodevalancheDesktopAppProvidedCredential`; it is not substituted by a handwritten restoration algorithm. No real environment/profile/credential data enters the oracle.

The `protocol` replay accepts ordered `request`, `chunk`, `chunkBytes`, `decision`, and `fail` actions. Byte chunks pass through the same `StringDecoder('utf8')` boundary as the actual provider. Every action drains promise microtasks; synchronous text/tool/permission callbacks therefore precede resolved-call events in one combined chunk. Decisions settle queued approval promises. `throw` exercises the actual denial catch. Errors compare normalized codes rather than JavaScript Error prose. `stream_json` evidence is compared as parsed JSON; assistant and command-preview strings remain exact.

Current-TS issue preserved deliberately: a contradictory option `{optionId:'allow_once',kind:'allow_always'}` matches the legacy DeepSeek regex and grants the option. The generic Rust ACP builder is intentionally stricter, but the DeepSeek wrapper must reproduce its existing oracle until that product contract is changed explicitly. The differential test does not silently replace TS output with the safer generic result.

Run with exact local Node 24.18.1 after the parent builds `deepseek_replay` in the approved shared Cargo target. `FN3B_DEEPSEEK_REPLAY` may supply its explicit path. The test never invokes Cargo. The child gets temporary HOME/APPDATA/LOCALAPPDATA and a minimal environment; it reads no user profile or authentication state.
