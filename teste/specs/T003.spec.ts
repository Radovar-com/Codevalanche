import { test } from "../fixtures/installed"
import { createProjectThroughUI, journey } from "../lib/user-journeys"

test("T003 @P1 — Proiectul nou apare o singură dată și se deschide", async ({ app }, info) => {
  await journey(info, "Un proiect nou este confirmat o singură dată și se deschide în interfață.", async () => {
    const name = await createProjectThroughUI(app)
    return `Proiectul ${name} este unic în registrul real și are compozitorul deschis.`
  })
})
