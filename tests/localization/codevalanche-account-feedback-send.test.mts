import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CodevalancheFeedbackSendError,
  checkCodevalancheFeedbackDraft,
  codevalancheFeedbackFailureKey,
  sendCodevalancheAccountFeedback,
  toCodevalancheAccountFeedbackCategory,
} from '../../app/studio/settings/_components/feedback/codevalancheAccountFeedbackSend.ts'
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from '../../lib/localization/bundles/enSettings.ts'
import { CODEVALANCHE_SETTINGS_MESSAGES_RO } from '../../lib/localization/bundles/roSettings.ts'

test('the form types fold into the three categories the account table stores', () => {
  assert.equal(toCodevalancheAccountFeedbackCategory('feature_request'), 'idea')
  assert.equal(toCodevalancheAccountFeedbackCategory('something_else'), 'general')
  for (const type of ['account_provider', 'local_ai', 'app_performance_stability', 'device_connection', 'anything-new'])
    assert.equal(toCodevalancheAccountFeedbackCategory(type), 'bug')
})

test('the draft check names what to fix: 1-4000 characters, then the review box', () => {
  assert.equal(checkCodevalancheFeedbackDraft({ description: '   ', consent: true }), 'settings.feedback.descriptionLength')
  assert.equal(checkCodevalancheFeedbackDraft({ description: 'x'.repeat(4001), consent: true }), 'settings.feedback.descriptionLength')
  assert.equal(checkCodevalancheFeedbackDraft({ description: 'Crash', consent: false }), 'settings.feedback.confirmFirst')
  assert.equal(checkCodevalancheFeedbackDraft({ description: ` ${'x'.repeat(4000)} `, consent: true }), null)
})

test('signed-in feedback goes to the app\'s own account route with the session cookie and no credential of its own', async () => {
  let url = '', init: RequestInit | undefined
  await sendCodevalancheAccountFeedback({ description: '  Login loops  ', category: 'bug', consent: true }, async (input, options) => {
    url = String(input); init = options
    return Response.json({ ok: true, backend: 'supabase', delivery: 'confirmed', id: null })
  })
  assert.equal(url, '/api/codevalanche/accounts/feedback')
  assert.equal(init?.method, 'POST')
  assert.equal(init?.credentials, 'same-origin')
  assert.equal(init?.redirect, 'error')
  assert.equal(new Headers(init?.headers).has('authorization'), false)
  assert.deepEqual(JSON.parse(String(init?.body)), { description: 'Login loops', category: 'bug', consent: true })
})

test("nothing is sent without the person's confirmation", async () => {
  await assert.rejects(sendCodevalancheAccountFeedback({ description: 'Feedback', category: 'bug', consent: false }, async () => { throw new Error('must not send') }), /feedback_consent_required/)
})

test('a refused or unconfirmed send is never reported as delivered', async () => {
  const failure = async (answer: () => Response | Promise<Response>) => {
    try { await sendCodevalancheAccountFeedback({ description: 'Feedback', category: 'general', consent: true }, async () => answer()); return null }
    catch (error) { assert.ok(error instanceof CodevalancheFeedbackSendError); return { reason: error.message, status: error.status } }
  }
  assert.deepEqual(await failure(() => Response.json({ ok: false, reason: 'rate_limited' }, { status: 429 })), { reason: 'rate_limited', status: 429 })
  assert.deepEqual(await failure(() => Response.json({ ok: false, reason: 'sign_in_required' }, { status: 401 })), { reason: 'sign_in_required', status: 401 })
  assert.deepEqual(await failure(() => new Response('gateway', { status: 502 })), { reason: 'account_service_unavailable', status: 502 })
  assert.deepEqual(await failure(() => { throw new TypeError('offline') }), { reason: 'account_service_unavailable', status: undefined })
  assert.deepEqual(await failure(() => Response.json({ ok: true })), { reason: 'account_signal_unconfirmed', status: undefined })
  assert.deepEqual(await failure(() => Response.json({ ok: true, delivery: 'confirmed' })), null)
})

test('every failure is said in plain words in each language, never as a silent loss', () => {
  const cases: Array<[unknown, string]> = [
    [new CodevalancheFeedbackSendError('rate_limited', 429), 'settings.feedback.rateLimited'],
    [Object.assign(new Error('account_signal_unavailable'), { status: 429 }), 'settings.feedback.rateLimited'],
    [new CodevalancheFeedbackSendError('sign_in_required', 401), 'settings.feedback.contextSignInRequired'],
    [new CodevalancheFeedbackSendError('account_context_changed', 409), 'settings.feedback.contextSignInRequired'],
    [new Error('account_signal_refused'), 'settings.feedback.contextSignInRequired'],
    [new CodevalancheFeedbackSendError('account_forbidden', 403), 'settings.feedback.accountRestricted'],
    [new CodevalancheFeedbackSendError('origin_rejected', 403), 'settings.feedback.serviceUnavailable'],
    [new CodevalancheFeedbackSendError('invalid_fields', 400), 'settings.feedback.notAccepted'],
    [new CodevalancheFeedbackSendError('account_signal_unconfirmed'), 'settings.feedback.notConfirmed'],
    [new CodevalancheFeedbackSendError('backend_not_supported', 409), 'settings.feedback.serviceUnavailable'],
    [new CodevalancheFeedbackSendError('account_service_unavailable', 503), 'settings.feedback.serviceUnavailable'],
    [new TypeError('Failed to fetch'), 'settings.feedback.serviceUnavailable'],
    [undefined, 'settings.feedback.serviceUnavailable'],
  ]
  for (const [error, key] of cases) {
    assert.equal(codevalancheFeedbackFailureKey(error), key, String((error as Error | undefined)?.message))
    for (const messages of [CODEVALANCHE_SETTINGS_MESSAGES_EN, CODEVALANCHE_SETTINGS_MESSAGES_RO] as Array<Record<string, unknown>>)
      assert.equal(typeof messages[key], 'string', key)
  }
  assert.equal(typeof (CODEVALANCHE_SETTINGS_MESSAGES_EN as Record<string, unknown>)['settings.feedback.signInToSend'], 'string')
})
