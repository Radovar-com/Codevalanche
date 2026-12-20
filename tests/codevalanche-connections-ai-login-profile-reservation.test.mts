import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { createCodevalancheDesktopCodexAccountProfile } from "../lib/desktop/codevalancheDesktopCodexAccountProfiles.ts"
import { createCodevalancheDesktopClaudeAccountProfile } from "../lib/desktop/codevalancheDesktopClaudeAccountProfiles.ts"

test("server reservations choose one managed profile locator and cannot reuse an existing or redirected locator", async t => {
  const parent = path.resolve('.dev-profile/tests')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(path.join(parent, 'login-reservation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
  for (const create of [createCodevalancheDesktopCodexAccountProfile, createCodevalancheDesktopClaudeAccountProfile]) {
    const first = create(env, { profileId: 'acct_aabbccdd' } as never)
    assert.equal(first!.profileId, 'acct_aabbccdd', 'the durable request owns a deterministic private locator')
    assert.equal(create(env, { profileId: 'acct_aabbccdd' } as never), null, 'an existing profile must never be merged or reused by a new reservation')
    assert.equal(create(env, { profileId: '../outside' } as never), null)
    assert.ok(first!.home.startsWith(root + path.sep))
  }
})
