import { test } from "../fixtures/installed"
import { journey, serverTask } from "../lib/user-journeys"

test("T033 @P2 — Același server gestionat supraviețuiește celor două ture", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "După ambele ture, serverul păstrează identitatea sesiunii gestionate, răspunde HTTP și apare în Preview-ul real.", () => serverTask(app, "codex", "T033"))
})
