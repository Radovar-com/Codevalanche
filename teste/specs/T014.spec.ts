import { test } from "../fixtures/installed"
import { journey, seedBaseline } from "../lib/user-journeys"
import { prepareProjectTabs, switchProjectTab } from './helpers/project-switch'

test("T014 @P1 — Schimbarea proiectului afișează imediat fișierele potrivite", async ({ app }, info) => {
  await journey(info, "Clickul pe tab, Files și identitatea proiectului/sursei sunt confirmate stabil în cel mult 5 secunde pentru fiecare schimbare.", async () => {
    const [alfa, beta] = (await seedBaseline(app)).projects
    await prepareProjectTabs(app.page, [alfa!, beta!])
    const times: number[] = []
    for (const target of [alfa!, beta!, alfa!]) {
      const other = target === alfa ? beta! : alfa!
      times.push(await switchProjectTab(app.page, target, other))
    }
    return `Cele trei schimbări au afișat proiectul și fișierele corecte în ${times.join(", ")} ms, fără revenire la proiectul anterior.`
  })
})
