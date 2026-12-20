// Treapta 1, pasul 2: dacă eticheta schimbă modelul sau agentul lucrează în alt folder, alegerea omului nu a fost respectată.
import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { agentAlegere, agentDelegat, comportamentUrmarire, ecranAlegere, observaCoada, pregatesteCoordonator, sarcinaNoua, turaDelegata } from '../lib/adevar.ts'
import { contAgentAles, folderPeEcran, modelAfisatAles, textEfect, verdictAlegere } from '../lib/adevar-verdict.ts'
import { pickPlaylistNativeModel } from '../lib/models-response.ts'
import { classifyCodevalancheModelSelection } from '../../lib/ai/codevalancheProviderContracts.ts'
import { api, composerInput, enterGuest, history, ids, modelsInventory, openConversation, ownedPath, permissionId, readRun, seedBaseline, selectHarness, selectPermission, send } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()

for (const harness of ['codex', 'claude-code'] as const) {
  for (const cale of ['prima', 'coada', 'dupa-stop', 'delegat'] as const) {
    test(`D17 ${cale} verifică modelul și folderul (${harness === 'codex' ? 'Codex' : 'Claude'})`, async ({}, info) => {
      test.setTimeout(15 * 60_000)
      const app = await StachetaApp.launch()
      const marker = `ALEGERE_${crypto.randomUUID().slice(0, 8)}`
      const filename = `${marker}.txt`
      const content = `${marker}\n`
      try {
        const selection = await pas(info, app, 'Alegi contul, modelul și accesul complet', 'Modelul calificat există pe contul oficial al agentului ales', async () => {
          await enterGuest(app)
          const baseline = await seedBaseline(app, false)
          const nativeAccounts = (await modelsInventory(app))!.entries.filter(row =>
            row.kind === 'native_account' && row.method === 'official_login')
          const list = nativeAccounts.filter(row => row.harnessId === harness)
          expect(list).toHaveLength(1)
          const connection = list[0]!
          const reference = pickPlaylistNativeModel(connection, harness)
          const model = classifyCodevalancheModelSelection(reference.modelId)
          if (model.kind !== 'qualified') throw Error('nedovedit: model necalificat')
          return { model: model.modelId, connection, nativeAccounts, modelLabel: reference.label, baseline }
        })
        const { w, folder, beforeScreen, runId, root } = await pas(info, app, 'Trimiți cererea cu un marcaj unic', 'Agentul execută cererea în folderul ales', async () => {
          if (cale === 'delegat') {
            const coord = await pregatesteCoordonator(app)
            await ownedPath(app, coord.rootDir)
            if (await readFile(path.join(coord.rootDir, 'probe-git-root.txt'), 'utf8').catch(() => '') !== 'ready') {
              execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: coord.rootDir })
              await writeFile(path.join(coord.rootDir, 'probe-git-root.txt'), 'ready')
              execFileSync('git', ['add', 'probe-git-root.txt'], { cwd: coord.rootDir })
              execFileSync('git', ['-c', 'user.name=Probe', '-c', 'user.email=probe@local', 'commit', '-qm', 'fixture for delegated worktree'], { cwd: coord.rootDir })
            }
            const projects = `/api/codevalanche/workspaces/${encodeURIComponent(coord.id)}/projects`
            const settings = (await api(app, projects)).state?.project?.settings
            if (settings?.useWorktrees === false) {
              await api(app, projects, 'POST', { action: 'settings', expectedSettingsRevision: settings.revision, patch: { useWorktrees: true } })
            }
            const delegated = await agentDelegat(app, coord, `Start exactly one ${harness === 'codex' ? 'Codex' : 'Claude'} agent using model ${selection.model} and full access, in a separate git worktree of this project. Give it this task: create ${filename} in its current folder with one line ${marker}. Do not do the task yourself.`)
            const w = delegated.workspace
            await openConversation(app, w)
            const runId = await turaDelegata(app, w)
            let worktree = delegated.worktreePath ?? ''
            await expect.poll(async () => {
              const view = (await api(app, projects + '?view=overview')).view
              worktree = (view.tasks as { conversationId: string; worktreePath?: string }[]).find(task => task.conversationId === w.conversationId)?.worktreePath ?? ''
              return Boolean(worktree) && !same(worktree, w.rootDir)
            }, { timeout: 30_000, intervals: [250, 500] }).toBe(true).catch(() => undefined)
            if (!worktree || same(worktree, w.rootDir)) throw Error('nedovedit: calea copiei agentului nu este disponibilă')
            return { w, folder: worktree, beforeScreen: await ecranAlegere(app, w), runId, root: w.rootDir }
          }
          if (cale === 'coada') await comportamentUrmarire(app, 'queue')
          let w = await prepare(app, harness, 'ALEGERE')
          if (cale === 'prima') {
            w = await sarcinaNoua(app, w)
            await selectHarness(app, harness)
            await selectPermission(app, harness, 'full')
          }
          const chosen = await ecranAlegere(app, w)
          expect(chosen.model?.trim(), 'modelul ales are o etichetă vizibilă').toBeTruthy()
          let held: string | null = null
          if (cale === 'coada' || cale === 'dupa-stop') {
            held = await send(app, w, 'Run node -e "setTimeout(() => {}, 30000)" in the foreground and wait for it to end.')
            await expect.poll(async () => (await readRun(app, held!)).state?.status, { timeout: 30_000 }).toBe('running')
            if (cale === 'dupa-stop') {
              await app.page.getByTestId(ids.stop).click()
              await expect.poll(async () => (await readRun(app, held!)).state?.status, { timeout: 30_000 }).toBe('cancelled')
            }
          }
          const prompt = `In the current working directory, create the relative file ${filename} with exactly one line containing ${marker}. Finish the last line with a newline. Then reply exactly FILE_READY.`
          await composerInput(app).fill(prompt)
          const beforeScreen = await ecranAlegere(app, w)
          expect(beforeScreen.model, 'alt-model: eticheta s-a schimbat înainte de Send').toBe(chosen.model)
          expect(beforeScreen.permisiune).toBe(permissionId(harness, 'full'))
          const before = new Set((await history(app, w)).map(row => row.runId))
          await app.page.getByTestId(ids.send).click()
          if (cale === 'coada') await expect.poll(async () =>
            (await observaCoada(app, w, before, [marker])).coadaCurenta, { timeout: 10_000 }).toContain(marker)
          if (cale === 'prima') {
            await expect.poll(() => new URL(app.page.url()).searchParams.get('conversationId')).not.toBe('draft-new')
            const id = new URL(app.page.url()).searchParams.get('conversationId')
            if (!id) throw Error('nedovedit: prima trimitere nu are ID de conversație')
            w = { ...w, conversationId: id }
          }
          let runId = ''
          await expect.poll(async () => {
            const added = (await history(app, w)).filter(row => !before.has(row.runId))
            expect(added.length).toBeLessThanOrEqual(1)
            runId = added[0]?.runId ?? ''
            return runId
          }, { timeout: 90_000 }).not.toBe('')
          if (cale === 'prima') {
            const afterSend = await ecranAlegere(app, w)
            expect(afterSend.model, 'alt-model: eticheta s-a schimbat la prima trimitere').toBe(beforeScreen.model)
          }
          return { w, folder: w.rootDir, beforeScreen, runId, root: w.rootDir }
        })
        const sibling = selection.baseline.projects.find(p => !same(p.rootDir, root))?.rootDir
        const read = async (dir: string) => {
          const target = await ownedPath(app, path.join(dir, filename))
          return readFile(target, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null
            throw error
          })
        }
        const actual = await pas(info, app, 'Compari execuția și fișierul', 'Contul/modelul/modul/folderul și efectul respectă selecția', async () => {
          let agent = await agentAlegere(app, runId)
          await expect.poll(async () => {
            agent = await agentAlegere(app, runId)
            return agent.stare
          }, { timeout: 120_000 }).toBe('finished')
          const wrongRoots = [sibling, !same(root, folder) ? root : undefined].filter((dir): dir is string => Boolean(dir))
          const observation = {
            agent: agent.harness === null ? null : agent.harness === harness,
            model: agent.model === null ? null : agent.model === selection.model,
            modelEcran: modelAfisatAles(beforeScreen.model, selection.model, selection.modelLabel),
            folderEcran: folderPeEcran({ folderAfisat: beforeScreen.folder, proiectAfisat: beforeScreen.proiect, proiect: w.name, radacina: root, asteptat: folder }),
            cont: contAgentAles(agent.cont, selection.connection, selection.nativeAccounts),
            permisiune: agent.permisiune === undefined ? null : agent.permisiune === permissionId(harness, 'full'),
            folder: agent.folder === null ? null : same(agent.folder, folder),
            fisier: textEfect(await read(folder) ?? '') === content,
            fisierStrain: (await Promise.all(wrongRoots.map(read))).some(value => value !== null),
            salvat: true,
          }
          const v = verdictAlegere(observation)
          info.annotations.push({ type: 'alegere', description: JSON.stringify({ runId, cale, folderAsteptat: folder, beforeScreen, dateAgent: agent, contAsteptat: { id: selection.connection.connectionId, aliasPublic: selection.connection.legacyConnectionId }, ...observation, ...v }) })
          if (!v.ok) throw Error(v.fel)
          return observation
        })
        await pas(info, app, 'Închizi și redeschizi firul', 'Istoricul ține tura și fișierul original rămâne în locul ales', async () => {
          await app.restart()
          await enterGuest(app)
          await openConversation(app, w)
          const rows = await history(app, w)
          const v = verdictAlegere({ ...actual, salvat: rows.filter(row => row.runId === runId).length === 1 && textEfect(await read(folder) ?? '') === content })
          info.annotations.push({ type: 'alegere-salvata', description: JSON.stringify({ runId, ...v }) })
          if (!v.ok) throw Error(v.fel)
        })
      } finally { await app.stop() }
    })
  }
}
