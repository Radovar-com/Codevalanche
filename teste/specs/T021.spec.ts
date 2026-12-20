import { test, expect } from "../fixtures/installed"
import { journey, modelsInventory } from "../lib/user-journeys"
import { pickPlaylistNativeModel } from "../lib/models-response"

test("T021 @P2 — Lista reală de modele este citită cu propriul contract", async ({ app }, info) => {
  await journey(info, "Robotul acceptă răspunsul real /models fără câmpul ok al rutelor de proiecte și confirmă ambele conexiuni CLI oficiale.", async () => {
    const inventory = await modelsInventory(app, "fresh")
    for (const harness of ["codex", "claude-code"] as const) {
      const rows = inventory.entries.filter(row => row.harnessId === harness && row.kind === "native_account" && row.method === "official_login")
      expect(rows).toHaveLength(1)
      expect(pickPlaylistNativeModel(rows[0]!, harness).modelId.length).toBeGreaterThan(0)
    }
    return "Răspunsul real al listei de modele a trecut verificarea HTTP și schema inventarului; conexiunile oficiale Codex și Claude sunt prezente."
  })
})
