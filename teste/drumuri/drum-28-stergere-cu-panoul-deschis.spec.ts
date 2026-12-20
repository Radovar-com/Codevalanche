import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { sarcinaNoua } from '../lib/adevar.ts'
import { verdictChatStersDePeEcran, type UrmePeEcran } from '../lib/adevar-verdict.ts'
import { api, enterGuest, finish, ownedPath, openConversation, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 28 (24 nov 2026, găsit de Sol cu mâna pe 1.1.75, 2 din 2): ștergi un chat cât e deschis în panoul din
// dreapta. Cardul dispare din Tasks, dar panoul păstra titlul chatului și mesajul în arborele de accesibilitate,
// iar la derulare mesajul șters reapărea pe ecran. Două trasee, amândouă păstrate în regresie:
//   din-ciorna    pornești dintr-un task nou (ciorna), deschizi chatul din Tasks, îl ștergi: aici era defectul
//   din-alt-chat  pornești dintr-un alt chat deja deschis: aici panoul se închidea corect și așa trebuie să rămână
// După Delete, din chatul șters nu mai rămâne nimic pe ecran: nici în panou, nici într-un mesaj, nici văzut, nici
// doar citibil de un cititor de ecran, nici după derulare.
for (const cale of ['din-ciorna', 'din-alt-chat'] as const) {
  test(`D28 ${cale}: chatul șters cu panoul deschis dispare de pe ecran (Claude)`, async ({}, info) => {
    test.setTimeout(20 * 60_000)
    const app = await StachetaApp.launch()
    const stamp = Date.now().toString(36)
    const marker = `PANOUQUARTZ${stamp.toUpperCase()}`
    const titlu = `De sters cu panoul ${stamp}`
    try {
      await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
      const setup = await pas(info, app, 'Deschizi un proiect cu două chaturi', 'Ambele chaturi există', async () => {
        const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `panou-${stamp}`)
        mkdirSync(rootDir, { recursive: true })
        writeFileSync(path.join(rootDir, 'README.md'), '# Proba panou\n')
        for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start']]) execFileSync('git', args, { cwd: rootDir })
        await ownedPath(app, rootDir)
        const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
          name: `Proba panou ${stamp}`, rootDir, startRequestId: `csr_drum28_${cale}_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
        })).workspace
        const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
        const make = async (title: string) => (await api(app, wroute + '/conversations', 'POST', { title })).conversation.id as string
        const doomed = { id: workspace.id as string, name: workspace.name, rootDir, conversationId: await make(titlu), key: 'panou' } as unknown as BaselineProject
        const keeper = { ...doomed, conversationId: await make(`Ramane ${stamp}`) } as BaselineProject
        return { wroute, doomed, keeper }
      })
      const talk = async (w: BaselineProject, word: string) => {
        await openConversation(app, w)
        await selectPermission(app, 'claude-code', 'full')
        await finish(app, await send(app, w, `Reply exactly ${word} and nothing else.`), 'claude-code')
      }
      await pas(info, app, 'Scrii în amândouă chaturile', 'Fiecare are un mesaj și un răspuns', async () => {
        await talk(setup.keeper, `MARTOR${stamp.toUpperCase()}`)
        await talk(setup.doomed, marker)
      })
      const card = () => app.page.getByTestId('sidebar-conversation-card')
        .and(app.page.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(setup.doomed.conversationId)}]`)).filter({ visible: true }).first()
      const panel = () => app.page.getByTestId('project-worker-panel')
      // Ce mai ține ecranul din chatul șters: în panouri (și cele ascunse), în mesaje, și ce se vede efectiv.
      const urme = (): Promise<UrmePeEcran> => app.page.evaluate(({ titlu, marker }) => {
        const words = (el: Element) => [el.textContent ?? '', ...[...el.querySelectorAll('[aria-label],[title],[alt]')].flatMap(node => [node.getAttribute('aria-label') ?? '', node.getAttribute('title') ?? '', node.getAttribute('alt') ?? ''])].join('\n')
        const panels = [...document.querySelectorAll('[data-testid="project-worker-panel"]')]
        const messages = [...document.querySelectorAll('[data-testid^="studio-chat-message"]')]
        return {
          panouri: panels.length,
          titluInPanou: panels.some(el => words(el.parentElement ?? el).includes(titlu)),
          mesajInPanou: panels.some(el => words(el).includes(marker)),
          mesajInMesaje: messages.some(el => words(el).includes(marker)),
          mesajVizibil: (document.body as HTMLElement).innerText.includes(marker),
        }
      }, { titlu, marker })
      const where = await pas(info, app, cale === 'din-ciorna' ? 'Pornești dintr-un task nou și deschizi chatul din Tasks' : 'Pornești din celălalt chat și deschizi chatul din Tasks',
        'Chatul se deschide și i se văd titlul și mesajul', async () => {
          if (cale === 'din-ciorna') await sarcinaNoua(app, setup.keeper)
          else await openConversation(app, setup.keeper)
          await card().click()
          await expect(app.page.getByText(marker).first()).toBeVisible({ timeout: 30_000 })
          const inPanou = await panel().filter({ visible: true }).count() > 0
          const before = await urme()
          info.annotations.push({ type: 'panou-inainte', description: JSON.stringify({ cale, inPanou, conversationInUrl: new URL(app.page.url()).searchParams.get('conversationId'), ...before }) })
          return { inPanou }
        })
      await pas(info, app, 'Ștergi chatul din meniul lui, cu el încă deschis', 'Fereastra de confirmare se închide și cardul dispare din Tasks', async () => {
        await card().click({ button: 'right' })
        await app.page.getByRole('menuitem', { name: /^(Delete chat|Șterge conversația)$/u }).click()
        await app.page.getByTestId('delete-conversation-confirm-dialog-confirm').click()
        await expect(app.page.getByTestId('delete-conversation-confirm-dialog')).toHaveCount(0, { timeout: 60_000 })
        await expect.poll(async () => (await api(app, setup.wroute + '/conversations?archived=include')).conversations.map((row: { id: string }) => row.id), { timeout: 30_000 }).not.toContain(setup.doomed.conversationId)
      })
      await pas(info, app, 'Te uiți la ce a rămas pe ecran, apoi derulezi', 'Din chatul șters nu mai e nimic: nici titlul, nici mesajul, nici după derulare', async () => {
        const clean = (u: UrmePeEcran) => !u.titluInPanou && !u.mesajInPanou && !u.mesajInMesaje && !u.mesajVizibil
        let dupaStergere = await urme()
        // Ecranul are câteva secunde să se așeze; verdictul se ia pe ultima citire.
        await expect.poll(async () => clean(dupaStergere = await urme()), { timeout: 15_000, intervals: [500, 1000] }).toBe(true).catch(() => undefined)
        const cardInLista = await card().count() > 0
        // Derularea care, pe 1.1.75, aducea mesajul șters înapoi: în panou dacă mai e, altfel în conversație.
        const target = await panel().filter({ visible: true }).count() > 0 ? panel().filter({ visible: true }).first() : app.page.getByTestId('codevalanche-composer-editor-row').first()
        const box = await target.boundingBox()
        if (box) {
          await app.page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 200))
          for (const delta of [-1200, 1200, -2400, 2400]) { await app.page.mouse.wheel(0, delta); await app.page.waitForTimeout(400) }
        }
        const dupaDerulare = await urme()
        const v = verdictChatStersDePeEcran({ cardInLista, dupaStergere, dupaDerulare })
        info.annotations.push({ type: 'panou-dupa-stergere', description: JSON.stringify({ cale, deschisInPanou: where.inPanou, cardInLista, dupaStergere, dupaDerulare, ...v }) })
        if (!v.ok) throw Error(`${v.fel} · după ștergere ${JSON.stringify(dupaStergere)} · după derulare ${JSON.stringify(dupaDerulare)}`)
      })
    } finally { await app.stop() }
  })
}
