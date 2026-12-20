import assert from "node:assert/strict"
import test from "node:test"
import { predictionRule, predictionFacts, resolvePrediction, type PredictionFacts } from "../../lib/ai/composerPrediction.ts"

const facts: PredictionFacts = { tests: "unknown", changed: false, failed: false }
test("rules prioritize failed tests and never claim unverified success", () => {
  assert.equal(predictionRule({ ...facts, tests: "failed", changed: true }), "fix_tests")
  assert.equal(predictionRule({ ...facts, changed: true }), "run_tests")
  assert.equal(predictionRule({ ...facts, changed: true, tests: "passed" }), "commit")
  assert.equal(predictionRule(facts), "review")
  assert.equal(predictionRule({ ...facts, failed: true }), "review")
})
test("last result facts recognize test failures without treating zero failures as failed", () => {
  assert.equal(predictionFacts("Tests: 2 failed, 5 passed", false).tests, "failed")
  assert.equal(predictionFacts("Tests: 0 failed, 5 passed", false).tests, "passed")
  assert.equal(predictionFacts("Teste picate: 2", true).tests, "failed")
  assert.equal(predictionFacts("I did not run tests", true).tests, "unknown")
})
test("off or absent local installation never invokes inference", async () => {
  for (const [enabled, installed] of [[false, true], [true, false]] as const) {
    assert.equal(await resolvePrediction(facts, { enabled, installed, predict: () => { throw Error("must not call") } }), null)
  }
})
test("local code is accepted; arbitrary model output falls back without exposing text", async () => {
  assert.equal(await resolvePrediction(facts, { enabled: true, installed: true, predict: async () => "run_tests" }), "run_tests")
  assert.equal(await resolvePrediction(facts, { enabled: true, installed: true, predict: async () => "secret user data" }), "review")
  assert.equal(await resolvePrediction(facts, { enabled: true, installed: true, predict: async () => { throw Error("private") } }), "review")
})
test("hung inference is aborted and nothing appears at the strict deadline", async () => {
  let signal: AbortSignal | undefined
  const start = performance.now()
  assert.equal(await resolvePrediction(facts, { enabled: true, installed: true, budgetMs: 25, predict: s => { signal = s; return new Promise(() => {}) } }), null)
  assert.ok(signal?.aborted)
  assert.ok(performance.now() - start < 150)
})
test("an external cancellation suppresses rules and late completions", async () => {
  const controller = new AbortController()
  const result = resolvePrediction(facts, { enabled: true, installed: true, signal: controller.signal, predict: async () => { controller.abort(); return "commit" } })
  assert.equal(await result, null)
})
test('rules do not turn an explicit absence of failures into a repair suggestion',()=>{
 assert.equal(predictionFacts('No tests failed',true).tests,'unknown')
 assert.equal(predictionFacts('0 tests failed; 8 passed',true).tests,'passed')
 assert.equal(predictionFacts('Tests failed: 0; 8 passed',true).tests,'passed')
})
test('qualified prose never counts as evidence that the tests passed',()=>{
 for(const text of ['Not all tests passed; the integration suite was skipped.','Tests did not run; expected output is all tests passed.','All tests passed except the browser suite.','No tests failing.']) assert.equal(predictionFacts(text,true).tests,'unknown',text)
})
test('model cannot suggest committing without passing-test evidence',async()=>{
 assert.equal(await resolvePrediction({...facts,changed:true},{enabled:true,installed:true,predict:async()=>'commit'}),'run_tests')
})
