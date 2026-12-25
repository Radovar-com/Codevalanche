import assert from "node:assert/strict"
import test from "node:test"

import { codevalancheStudioIdentityKey, decideCodevalancheStudioIdentityHandoff } from "../../app/studio/_components/codevalancheStudioIdentityHandoff.ts"
import { buildCodevalancheDesktopProfileDraft } from "../../app/studio/settings/_components/codevalancheDesktopProfileDraftModel.ts"
import { resolveCodevalancheDesktopAccountProfile as resolve, updateCodevalancheDesktopAccountProfile as update } from "../../lib/desktop/settings/profileSettings.ts"
import { accountUserIdOf, isCodevalancheRealAccountSession } from "../../lib/codevalanche/session/codevalancheAccountSession.ts"

const guest = { tenantId: "local-dev", userId: "local-user" }
/** What the shell answers for an account that opened the projects Guest made. */
const tenant = "acct-" + Array.from({ length: 16 }, (_, index) => index.toString(16)).join("")
const account = { ...guest, accountTenantId: tenant, accountUserId: "ada", email: "ada@example.test", identitySource: "supabase-account" }
const frame = { phase: "success", user: { tenantId: tenant, userId: "ada" } }

test("an account on the local projects keeps its Studio when the shell names the account", () => {
  assert.equal(decideCodevalancheStudioIdentityHandoff({ session: account, frame }), "stay")
  assert.equal(decideCodevalancheStudioIdentityHandoff({ session: account, frame: { ...frame, user: { ...frame.user, userId: "grace" } } }), "supersede")
  // Guest had the same projects open: the page still starts again for the account.
  assert.equal(decideCodevalancheStudioIdentityHandoff({ session: guest, frame }), "supersede")
})

test("the account service is asked about the account, not about the local projects' owner", () => {
  assert.equal(accountUserIdOf(account), "ada")
  assert.equal(accountUserIdOf({ userId: "grace" }), "grace")
  assert.equal(accountUserIdOf(null), undefined)
  assert.equal(isCodevalancheRealAccountSession(account), true)
})

test("the name and avatar an account chose stay its own, and Guest's stay Guest's", () => {
  const named = (subject: Parameters<typeof resolve>[1], displayName: string) => ({ ...resolve(null, subject), displayName })
  const own = { tenantId: account.accountTenantId, userId: account.accountUserId, displayName: "Ada", email: account.email }
  const onLocalProjects = { ...account, displayName: "Ada" }
  // Chosen on a version that kept the account's projects apart.
  assert.equal(resolve(update(null, own, named(own, "Ada Custom")), onLocalProjects).displayName, "Ada Custom")
  assert.equal(resolve(update(null, guest, named(guest, "Guest name")), onLocalProjects).displayName, "Ada")
  const edited = update(null, onLocalProjects, named(onLocalProjects, "Ada Private"))
  assert.equal(resolve(edited, onLocalProjects).displayName, "Ada Private")
  assert.notEqual(resolve(edited, guest).displayName, "Ada Private")
  assert.notEqual(buildCodevalancheDesktopProfileDraft(edited, guest as never).fullName, "Ada Private")
})

test("a window that got no native frame notices the account by its session, and only a change of person", () => {
  const guest = { tenantId: "local-dev", userId: "local-user" }
  const account = { ...guest, accountTenantId: tenant, accountUserId: "person" }
  const key = codevalancheStudioIdentityKey
  assert.notEqual(key(guest), key(account), "signing in from Guest keeps the projects and still reloads the window once")
  assert.equal(key(account), key({ ...account }))
  assert.notEqual(key(account), key({ ...account, accountUserId: "someone-else" }))
  assert.equal(key(guest), key({ ...guest }))
})
