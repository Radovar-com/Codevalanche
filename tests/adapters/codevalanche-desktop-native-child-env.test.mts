import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheDesktopNativeChildEnv } from "../../lib/desktop/codevalancheDesktopNativeChildEnv.ts"

test("native helper children receive only platform prerequisites and explicit non-secret roots", () => {
  const env = buildCodevalancheDesktopNativeChildEnv({
    sYsTeMrOoT: "C:\\Windows",
    Temp: "C:\\Temp",
    tMp: "C:\\Tmp",
    PATH: "C:\\Windows\\System32",
    HTTPS_PROXY: "http://proxy.invalid:8080",
    OPENAI_API_KEY: "provider-secret",
    CODEVALANCHE_SESSION_SECRET: "session-secret",
    CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: "launch-token",
    ARBITRARY_PARENT_VALUE: "must-not-cross",
  }, {
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\Users\\owner\\AppData\\Roaming\\Codevalanche",
  }, "win32")

  assert.deepEqual(env, {
    sYsTeMrOoT: "C:\\Windows",
    Temp: "C:\\Temp",
    tMp: "C:\\Tmp",
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\Users\\owner\\AppData\\Roaming\\Codevalanche",
  })
})

test("macOS native helper children retain locale and temp prerequisites without a proxy or credential", () => {
  const env = buildCodevalancheDesktopNativeChildEnv({
    HOME: "/Users/owner",
    TMPDIR: "/var/folders/test/T/",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    HTTP_PROXY: "http://proxy.invalid:8080",
    ANTHROPIC_API_KEY: "provider-secret",
    CODEVALANCHE_SESSION_SECRET: "session-secret",
    ARBITRARY_PARENT_VALUE: "must-not-cross",
  }, {}, "darwin")

  assert.deepEqual(env, {
    HOME: "/Users/owner",
    TMPDIR: "/var/folders/test/T/",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  })
})

test("explicit child additions cannot smuggle a Codevalanche credential", () => {
  const env = buildCodevalancheDesktopNativeChildEnv({}, {
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\Users\\owner\\AppData\\Roaming\\Codevalanche",
    CODEVALANCHE_SESSION_SECRET: "session-secret",
    CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: "launch-token",
  }, "win32")

  assert.deepEqual(env, {
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\Users\\owner\\AppData\\Roaming\\Codevalanche",
  })
})
