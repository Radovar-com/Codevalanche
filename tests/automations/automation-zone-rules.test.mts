import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { codevalancheStudioRoutineNextRuns } from "../../app/studio/_components/codevalancheStudioRoutineProposalModel.ts"
import type { CodevalancheDesktopAutomationTrigger } from "../../lib/desktop/codevalancheDesktopAutomationTypes.ts"

/** The Rust half is codevalanche-automation-delivery/tests/zone_rules.rs; both read this one list. */
const { rows } = JSON.parse(readFileSync(new URL("../_fixtures/automation-zone-rules.json", import.meta.url), "utf8")) as {
  rows: { timeZone: string; schedule: { preset: string; hour: number; minute: number; weekday: number | null }; now: string; next: string }[]
}
const two = (value: number) => String(value).padStart(2, "0")

test("the scheduled-task card shows the runs the engine will make, also where the clock law changed", () => {
  assert.ok(rows.length > 300)
  const locale = new Intl.Locale("ro-RO") as Intl.Locale & { getTimeZones?(): string[]; timeZones?: string[] }
  const zones = locale.getTimeZones?.() ?? locale.timeZones
  assert.ok(zones && zones.length === 1)
  assert.equal(rows.filter(row => row.timeZone === "ro-RO").length, 20)
  for (const { timeZone: id, schedule, now, next } of rows) {
    const timeZone = id === "ro-RO" ? zones[0] : id
    const trigger = { type: "schedule", preset: schedule.preset, time: `${two(schedule.hour)}:${two(schedule.minute)}`,
      ...(schedule.weekday ? { weekday: schedule.weekday } : {}) } as CodevalancheDesktopAutomationTrigger
    const [first] = codevalancheStudioRoutineNextRuns(trigger, Date.parse(now), timeZone, 1)
    assert.equal(first === undefined ? null : new Date(first).toISOString(), next, `${timeZone} ${JSON.stringify(schedule)} after ${now}`)
  }
})
