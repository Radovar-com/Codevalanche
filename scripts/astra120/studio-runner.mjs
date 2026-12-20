import path from "node:path"
import { fileURLToPath } from "node:url"
import { restoreStudioConfiguration, snapshotStudioConfiguration } from "./studio-config-snapshot.mjs"
import { withStudioFixtureDirectory } from "./studio-fixture-lifetime.mjs"
import { runStudioPlaywright } from "./studio-playwright-process.mjs"
import { buildStudioOwnedProfileEnvironment } from "./studio-profile-environment.mjs"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const snapshot = await snapshotStudioConfiguration(repositoryRoot)
const cli = path.join(repositoryRoot, "node_modules/@playwright/test/cli.js")
await withStudioFixtureDirectory(async directory => {
  try {
    process.exitCode = await runStudioPlaywright(cli, ["test", "-c", "playwright.astra120.config.ts", ...process.argv.slice(2)], {
      cwd: repositoryRoot,
      env: buildStudioOwnedProfileEnvironment(directory),
      stdio: "inherit",
    })
  } finally {
    // Normal completion and the CLI's graceful SIGINT path finish webServer
    // teardown before configuration and the owned fixture parent are removed.
    await restoreStudioConfiguration(repositoryRoot, snapshot)
  }
})
