import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const shell = (path: string) => readFileSync(new URL("../../desktop/src-tauri/" + path, import.meta.url), "utf8")

test("the local account fixture is opt-in, debug-only and bound to an isolated playlist", () => {
  const cargo = shell("Cargo.toml")
  assert.match(cargo, /^account-idle-probe = \[\]$/m)
  assert.doesNotMatch(cargo.replace(/^account-idle-probe = \[\]\r?$/m, ""), /account-idle-probe/)
  const auth = shell("src/fn7_host/auth/mod.rs")
  assert.match(auth, /#\[cfg\(all\(feature = "account-idle-probe", not\(debug_assertions\)\)\)\]\s*compile_error!/)
  assert.match(auth, /#\[cfg\(all\(feature = "account-idle-probe", debug_assertions\)\)\]\s*pub mod idle_probe;/)
  assert.match(shell("src/main.rs"), /if !codevalanche_desktop_shell::fn7_auth::idle_probe::isolated_launch\(\) \{\s*std::process::exit\(2\)/)
  const fixture = shell("src/fn7_host/auth/idle_probe.rs")
  assert.match(fixture, /playlist_mode::config::parse/)
  assert.match(fixture, /!mode\.root\.exists\(\)/)
  assert.match(fixture, /config\.value\("CODEVALANCHE_SUPABASE_URL"\) != Some\(SERVER\)/)
  assert.doesNotMatch(fixture, /ureq::|reqwest::|Tcp(Stream|Listener)|ServiceDoor/)
  for (const home of ["USERPROFILE", "HOME", "LOCALAPPDATA", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "KIMI_CODE_HOME", "ZCODE_DATA_BASE_DIR", "ZCODE_STORAGE_DIR", "GH_CONFIG_DIR"]) {
    assert.ok(fixture.includes('("' + home + '", home.'))
  }
  assert.match(fixture, /HttpTransport for OfflineProviders[\s\S]*?Err\(codevalanche_ai_connections::TransportError::Upstream\)/)
  const providers = shell("src/native_ai_connections.rs")
  assert.match(providers, /#\[cfg\(all\(feature = "account-idle-probe", debug_assertions\)\)\]\s*let transport = crate::fn7_auth::idle_probe::OfflineProviders;/)
  assert.match(providers, /#\[cfg\(not\(all\(feature = "account-idle-probe", debug_assertions\)\)\)\]\s*let transport = codevalanche_ai_connections::transport::NativeTransport::from_environment/)
})
