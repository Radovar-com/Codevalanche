import { test } from "../fixtures/installed"
import { journey, serverTask } from "../lib/user-journeys"

test("T007 @P1 — Serverul Claude supraviețuiește ambelor ture", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Serverul Claude răspunde după prima tură și după încă un mesaj, apoi este vizibil în Preview.", () => serverTask(app, "claude-code", "T007"))
})
