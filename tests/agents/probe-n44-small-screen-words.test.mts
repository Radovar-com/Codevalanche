// N44, two small screen defects:
// (a) a merge that waits because the PROJECT folder is on another branch says that the agent's
//     branch moved. The engine means the folder (merge.rs, "base_moved"): the owner must act there.
// (b) a hard question does not fit in "Waiting on you" although the window has room for it.
import assert from "node:assert/strict"
import test from "node:test"
import { mountU1a } from "../_helpers/n10U1aMount.mts"
import { codevalancheStudioMergeCard } from "../../app/studio/_components/codevalancheStudioMergeCardModel.ts"
import { CODEVALANCHE_COORDINATOR_MESSAGES_EN } from "../../lib/localization/bundles/enCoordinator.ts"
import { CODEVALANCHE_COORDINATOR_MESSAGES_RO } from "../../lib/localization/bundles/roCoordinator.ts"

/** The first line of the card of a merge that waits for this reason, in both languages. */
function waitingWords(reason: string) {
  const merge = { state: "waiting", reason, branch: "feature", target: "main", files: ["app.ts"] }
  const card = codevalancheStudioMergeCard({ title: "Login", merge } as never)
  const key = card!.lines![0]!.key as keyof typeof CODEVALANCHE_COORDINATOR_MESSAGES_EN
  return [CODEVALANCHE_COORDINATOR_MESSAGES_EN[key], CODEVALANCHE_COORDINATOR_MESSAGES_RO[key]].map(String)
}

test("a merge held back by the project folder's branch speaks of the project folder", () => {
  // Control: the other reason about the folder already does.
  for (const words of waitingWords("dirty")) assert.match(words, /folder/i)
  for (const words of waitingWords("base_moved")) assert.match(words, /folder/i, `"${words}" does not name the project folder`)
})

const question = (long: boolean) => ({
  requestId: "q".repeat(64), recommended: 0, state: "open", atMs: 1_700_000_000_000,
  question: long ? "Datele clienților se mută în noua bază. Cum procedăm cu conturile care au aceeași adresă de email, dar nume diferite?" : "Publicăm acum?",
  options: long ? [
    { label: "Le unim automat", consequence: "Contul cel mai nou rămâne; comenzile celuilalt trec la el. Nu se mai pot despărți fără copia de siguranță." },
    { label: "Le păstrăm separate", consequence: "Nimic nu se pierde, dar clientul vede două conturi până când alege el unul dintre ele la următoarea intrare." },
    { label: "Întrebăm fiecare client", consequence: "Trimitem un mesaj și așteptăm răspunsul; mutarea se termină abia după ce răspund toți sau trec două săptămâni." },
  ] : [{ label: "Da", consequence: "Azi." }, { label: "Nu", consequence: "Mâine." }],
})

for (const long of [false, true]) test(long ? "a hard question is seen whole while the window has room" : "control: a short question is seen whole", async t => {
  const { page } = await mountU1a(t, { tasks: [], overview: { ownerQuestions: [question(long)] }, panel: true, width: 1440, height: 900 })
  await page.getByTestId("coordinator-decisions-toggle").click()
  const scroll = page.getByTestId("coordinator-decisions-scroll")
  await scroll.getByRole("radio").first().waitFor()
  await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running"))
  const seen = await scroll.evaluate(node => {
    const panel = node.closest('[role="dialog"]')!.getBoundingClientRect()
    return { hidden: node.scrollHeight - node.clientHeight, roomBelow: Math.round(innerHeight - panel.bottom) }
  })
  // The question may scroll only when the window itself has no more room.
  assert.ok(seen.hidden <= 1 || seen.roomBelow < 40, `${seen.hidden} px of the question are hidden while ${seen.roomBelow} px of the window are free below`)
})
