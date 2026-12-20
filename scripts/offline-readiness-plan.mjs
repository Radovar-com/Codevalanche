/** Shared with the determinism gate: these are the exact child invocations. */
export function buildOfflineReadinessInvocations() {
  return [
    ["--experimental-strip-types", "--experimental-test-module-mocks", "--import", "./scripts/prepare-contained-fs-test-probe.mjs", "--test", "--test-concurrency=1",
      "tests/plugins/codevalanche-security-codex-mcp-channel.test.mts", "tests/shared/codevalanche-security-private-directory-stress.test.mts", "tests/plugins/codevalanche-security-mcp-orphan-cleanup.test.mts", "tests/agents/codevalanche-security-journal-stress.test.mts", "tests/shared/codevalanche-security-offline-isolation.test.mts",
      "tests/agents/codevalanche-agent-journal-compaction-crash.test.mts", "tests/agents/codevalanche-durable-journal-streamed-output-appends.test.mts"],
    ["node_modules/@playwright/test/cli.js", "test", "--config", "playwright.offline-readiness.config.ts"],
  ]
}
