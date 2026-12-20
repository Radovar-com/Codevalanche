import { test, expect } from "../fixtures/installed"
import { approvalCount, journey, permissionId, recordedPermission, writeTask, type Harness } from "../lib/user-journeys"

test("T008 @P1 — Acces complet nu cere aprobări pentru niciun agent", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Codex și Claude fac operația cerută în Acces complet fără nicio aprobare reală.", async () => {
    for (const harness of ["codex", "claude-code"] as Harness[]) {
      const { result } = await writeTask(app, harness, "T008", `full-${harness}.txt`)
      expect(approvalCount(result)).toBe(0)
      expect(recordedPermission(result)).toBe(permissionId(harness, "full"))
    }
    return "Ambele CLI-uri reale au scris fișierul; selecția Acces complet este înregistrată și nu există evenimente de aprobare."
  })
})
