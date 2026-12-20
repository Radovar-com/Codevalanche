import {
  verifyProductionReadinessInternal,
} from "../../scripts/release/production-readiness-internal.mjs"

export async function verifyProductionReadiness(input = {}) {
  if (process.env.NODE_TEST_CONTEXT === undefined) {
    throw new Error("production_readiness_test_dependency_outside_test_runner")
  }
  const { supplyChainExtraction, ...publicInput } = input
  return verifyProductionReadinessInternal(publicInput, supplyChainExtraction)
}
