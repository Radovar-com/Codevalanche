import path from "node:path"
import { CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS, findCodevalancheE2eRealProfileLocators } from "../codevalanche-e2e-profile-isolation.mjs"

/** Keep the real-profile refusal before assigning this run's disposable profile. */
export function buildStudioOwnedProfileEnvironment(directory, inherited = process.env) {
  const violations = findCodevalancheE2eRealProfileLocators(inherited)
  if (violations.length) {
    throw new Error(`Refusing to start the browser-test server against the real Codevalanche profile: ${violations.map(violation => violation.name).join(", ")}`)
  }
  const environment = {
    ...inherited,
    ASTRA120_STUDIO_FIXTURE_ROOT: directory,
    CODEVALANCHE_E2E_RUN_ROOT: path.join(directory, "profile"),
  }
  for (const locator of CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS) {
    const owned = path.join(environment.CODEVALANCHE_E2E_RUN_ROOT, locator.leaf)
    environment[locator.name] = owned
    environment[locator.legacy] = owned
  }
  return environment
}
