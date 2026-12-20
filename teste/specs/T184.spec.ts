import { test, expect } from '../fixtures/installed'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expectFile, openConversation, ownedPath, project } from '../lib/user-journeys'
import { closeAndReopen, createFile, replaceFile, robustnessPrerequisites, selectedProject } from './areas/h'

import { withSessionRecoveryWitness } from './helpers/session-recovery-witness'

robustnessPrerequisites()

test('T184 @P2 — Close după salvare CAS păstrează exact Unicode, CRLF și fișierul gol', async ({ app }, info) => {
  const workspace = await project(app)
  await withSessionRecoveryWitness(app, workspace, info, async () => {
    await openConversation(app, workspace)
    const first = 'T184 versiunea veche\r\n'
    const final = 'T184 șțâîă 🧪\r\nlinia a doua\r\n'
    await createFile(app, workspace, 'h-close-unicode.txt', first)
    await replaceFile(app, workspace, 'h-close-unicode.txt', first, final)
    const physicalFile = await ownedPath(app, path.resolve(workspace.rootDir, 'h-close-unicode.txt'))
    expect(await readFile(physicalFile)).toEqual(Buffer.from(final, 'utf8'))
    await createFile(app, workspace, 'h-close-empty.txt', '')
    await closeAndReopen(app)
    await selectedProject(app, workspace)
    await expectFile(app, workspace, 'h-close-unicode.txt', final)
    expect(await readFile(await ownedPath(app, physicalFile))).toEqual(Buffer.from(final, 'utf8'))
    await expectFile(app, workspace, 'h-close-empty.txt', '')
  })
})
