import { test } from "../fixtures/installed"
import { createProjectThroughUI, journey } from "../lib/user-journeys"

test("T026 @P2 — Proiectul cu nume este creat prin formularul web real", async ({ app }, info) => {
  await journey(info, "Missions → New deschide formularul real cu nume; proiectul este creat o singură dată și se deschide.", async () => {
    const name = await createProjectThroughUI(app, "T026")
    return `Formularul web real a creat și deschis proiectul unic ${name}; nu a fost înlocuit pickerul de foldere al sistemului.`
  })
})
