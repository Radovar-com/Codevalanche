import { test } from '../fixtures/installed'
import { expectFile, openConversation, project } from '../lib/user-journeys'
import { crashAndRecover, createFile, replaceFile, robustnessPrerequisites, selectedProject } from './areas/h'

import { withSessionRecoveryWitness } from './helpers/session-recovery-witness'

robustnessPrerequisites()

test('T188 @P2 — Crash după confirmarea salvării păstrează ultima versiune completă', async ({ app }, info) => {
  const workspace = await project(app)
  await withSessionRecoveryWitness(app, workspace, info, async () => {
    await openConversation(app, workspace)
    const first = 'T188_OLD\n'
    const last = 'T188_NEW_șț 🧪\n' + 'date complete\n'.repeat(256)
    await createFile(app, workspace, 'h-crash-committed.txt', first)
    await replaceFile(app, workspace, 'h-crash-committed.txt', first, last)
    await crashAndRecover(app)
    await selectedProject(app, workspace)
    await expectFile(app, workspace, 'h-crash-committed.txt', last)
  })
})
