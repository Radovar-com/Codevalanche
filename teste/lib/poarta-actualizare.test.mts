import assert from "node:assert/strict"
import test from "node:test"
import { SCHEMA_OBSERVARE, verdictObservare } from "./poarta-actualizare.ts"

const observatie = (activeTaskCount: number, peste: Record<string, unknown> = {}) => ({
  ok: true,
  observation: { schema: SCHEMA_OBSERVARE, nonce: "a".repeat(48), fingerprint: "b".repeat(64), version: "1.1.76", rollback: false, activeTaskCount, observedAtMs: 1, ...peste },
})

test("defectul din 1.1.74 și 1.1.75: aplicația nu știe ce mai rulează și proba îl vede roșu", () => {
  const verdict = verdictObservare({ ok: false, error: "update_activity_unavailable" })
  assert.equal(verdict.fel, "nu-stie")
  assert.equal(verdict.ok, false)
})

test("aplicația știe că nu rulează nimic: verde", () => {
  assert.equal(verdictObservare(observatie(0)).fel, "stie-liber")
  assert.equal(verdictObservare(observatie(0)).ok, true)
})

test("aplicația știe că rulează ceva: tot verde, pentru că știe; omul ar fi întrebat, nu refuzat", () => {
  assert.equal(verdictObservare(observatie(2)).fel, "stie-ocupat")
  assert.equal(verdictObservare(observatie(2)).ok, true)
})

test("un „ok” fără observație sau cu altă formă nu trece drept verde", () => {
  assert.equal(verdictObservare({ ok: true }).fel, "forma-gresita")
  assert.equal(verdictObservare(observatie(0, { schema: "alta" })).fel, "forma-gresita")
  assert.equal(verdictObservare(observatie(0, { nonce: "scurt" })).fel, "forma-gresita")
  assert.equal(verdictObservare(observatie(-1)).fel, "forma-gresita")
  assert.equal(verdictObservare(observatie(1.5)).fel, "forma-gresita")
})

test("alt refuz, o punte care lipsește sau niciun răspuns sunt roșii, nu sărite", () => {
  assert.equal(verdictObservare({ ok: false, error: "staged_installer_bridge_unavailable" }).fel, "necitit")
  assert.equal(verdictObservare({ eroare: "observeRestart is not a function" }).fel, "necitit")
  assert.equal(verdictObservare(null).ok, false)
})
