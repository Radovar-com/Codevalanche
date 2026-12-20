import path from "node:path"
import { pathToFileURL } from "node:url"

import {
  PRODUCTION_READINESS_GATE_IDS,
  renderProductionReadiness,
  runProductionReadinessCli,
  verifyProductionReadinessInternal,
} from "./production-readiness-internal.mjs"

export {
  PRODUCTION_READINESS_GATE_IDS,
  renderProductionReadiness,
}

export async function verifyProductionReadiness(input = {}) {
  if (Object.prototype.hasOwnProperty.call(input, "supplyChainExtraction")) {
    throw new Error("production_readiness_test_dependency_forbidden")
  }
  return verifyProductionReadinessInternal(input)
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) process.exitCode = await runProductionReadinessCli(process.argv.slice(2))
