import './_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  redactCodevalancheAgentUserFacingErrorText,
  formatCodevalancheAgentUserFacingError,
  describeCodevalancheAgentFailure,
  readCodevalancheAgentFailureSentenceKey,
} from '../lib/agent/codevalancheAgentErrorPresentation.ts'
import { describeCodevalancheStudioAutomationRunFailure } from '../app/studio/_components/codevalancheStudioAutomationsData.ts'
import { redactCodevalancheAgentStudioProjectionText } from '../lib/agent/codevalancheAgentStudioProjectionRedaction.ts'
import { redactSecretLikeJsonLines } from '../lib/agent/codevalancheSecretLikeRedaction.ts'
import { createExternalAgentDiagnosticTail, redactExternalAgentDiagnosticText } from '../lib/agent/codevalancheAgentExternalAgentRunHelpers.ts'

test('a Codex home check failure is distinct from expired authentication', () => {
  assert.equal(readCodevalancheAgentFailureSentenceKey('native_codex_home_unavailable'), 'studio.runStatus.failureCodexHome')
  assert.equal(readCodevalancheAgentFailureSentenceKey('codex_cli_not_signed_in'), 'studio.runStatus.failureCodexSignIn')
})

test('a deletion guard that a busy PC held back asks for another try in plain words', () => {
  assert.equal(readCodevalancheAgentFailureSentenceKey('agent_helper_stopped'), 'studio.runStatus.failureAgentHelperStopped')
  assert.equal(readCodevalancheAgentFailureSentenceKey('agent_start_timed_out'), 'studio.runStatus.failureAgentStartTimedOut')
  assert.equal(readCodevalancheAgentFailureSentenceKey('codex_delete_guard_busy'), 'studio.runStatus.failureCodexGuardBusy')
})

test('external and visible diagnostic text use the same masking entry point', () => {
  const opaque = 'fabricated-opaque-test-value'
  assert.equal(redactCodevalancheAgentUserFacingErrorText, redactExternalAgentDiagnosticText)
  assert.equal(redactExternalAgentDiagnosticText('Failed: ' + opaque, [opaque]), 'Failed: [REDACTED]')
  assert.deepEqual(['TOKEN=synthetic-fixture'].map(redactCodevalancheAgentUserFacingErrorText), ['TOKEN=[REDACTED]'])
})

test('S1 control: generic Studio model-output projection retains the existing literal-aware policy', () => {
  for (const code of ['PASSWORD=hunter2 (rejected by server)', 'TOKEN=abc123xyz - expired',
    'export GITHUB_TOKEN=hunter2token && git push', 'API_KEY=$Summer2026', 'SECRET=user.s3cr3tvalue',
    'API_KEY=process.env.TOKEN; TOKEN=getToken(); PASSWORD = password;']) {
    assert.equal(redactCodevalancheAgentStudioProjectionText(code), code)
  }
  assert.equal(redactCodevalancheAgentStudioProjectionText('API_KEY="fixture literal"; AIza123456'), 'API_KEY="[REDACTED]"; [REDACTED]')
})

test('chat and Automation failures strictly mask assignment values even when diagnostics resemble code', () => {
  // AC3 owner clarification: diagnostics use strict assignment masking; model output keeps its literal-aware policy.
  for (const [sentence, expected] of [
    ['PASSWORD=hunter2 (rejected by server)', 'PASSWORD=[REDACTED] (rejected by server)'],
    ['TOKEN=abc123xyz - expired', 'TOKEN=[REDACTED] - expired'],
    ['export GITHUB_TOKEN=hunter2token && git push', 'export GITHUB_TOKEN=[REDACTED] && git push'],
    ['API_KEY=$Summer2026', 'API_KEY=[REDACTED]'],
    ['SECRET=user.s3cr3tvalue', 'SECRET=[REDACTED]'],
    ['Failed evaluating API_KEY=process.env.TOKEN; TOKEN=getToken(); PASSWORD = password;', 'Failed evaluating API_KEY=[REDACTED]; TOKEN=[REDACTED]; PASSWORD = [REDACTED];'],
    ['Failed evaluating API_KEY=getApiKey(); SECRET=settings.SECRET; PASSWORD == input;', 'Failed evaluating API_KEY=[REDACTED]; SECRET=[REDACTED]; PASSWORD =[REDACTED] input;'],
    ['Failed evaluating API_KEY=${TOKEN}; TOKEN=$TOKEN; PASSWORD = password + suffix;', 'Failed evaluating API_KEY=[REDACTED]; TOKEN=[REDACTED]; PASSWORD = [REDACTED] + suffix;'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(sentence), expected)
    assert.equal(formatCodevalancheAgentUserFacingError(sentence), expected)
    assert.equal(describeCodevalancheAgentFailure('native_error_fixture', sentence), `${expected} (native_error_fixture)`)
    assert.equal(describeCodevalancheStudioAutomationRunFailure(`native_error_fixture: ${sentence}`), `${expected} (native_error_fixture)`)
  }
})

test('shared first-line failure redaction masks quoted literal assignments and Bearer credentials', () => {
  for (const [raw, expected] of [
    ['Failed with API_KEY="fixture literal"; TOKEN=\'another fixture\'; retry.', 'Failed with API_KEY="[REDACTED]"; TOKEN=\'[REDACTED]\'; retry.'],
    ['Failed with Authorization: Bearer fixtureBearer123 while reading native evidence.', 'Failed with Authorization: [REDACTED] while reading native evidence.'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    assert.equal(describeCodevalancheAgentFailure('native_error_fixture', raw), `${expected} (native_error_fixture)`)
    assert.equal(describeCodevalancheStudioAutomationRunFailure(`native_error_fixture: ${raw}`), `${expected} (native_error_fixture)`)
  }
})

test('shared error redaction preserves JSON syntax while strictly masking diagnostic assignment values', () => {
  const raw = '{"error":{"code":"native_error_fixture","message":"Failed evaluating API_KEY=process.env.TOKEN; TOKEN=getToken();"},"apiKey":"fixtureOpaqueJsonSecret","nested":{"access_token":"fixtureOpaqueToken"}}'
  const expected = '{"error":{"code":"native_error_fixture","message":"Failed evaluating API_KEY=[REDACTED]; TOKEN=[REDACTED];"},"apiKey":"[REDACTED]","nested":{"access_token":"[REDACTED]"}}'
  assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
  assert.equal(formatCodevalancheAgentUserFacingError(raw), 'Failed evaluating API_KEY=[REDACTED]; TOKEN=[REDACTED]; (native_error_fixture)')
})

test('S1: recorded diagnostic envelopes decode escaped JSON and NDJSON values while preserving protocol keys', () => {
  const fixtures = [
    [String.raw`{"error":{"message":"\u0050ASSWORD=hunter2 (rejected by server)"}}`, '{"error":{"message":"PASSWORD=[REDACTED] (rejected by server)"}}'],
    [String.raw`{"error":{"\u0061piKey":"hunter2json"},"count":401}`, String.raw`{"error":{"\u0061piKey":"[REDACTED]"},"count":401}`],
    [String.raw`{"error":{"message":"\u0041uthorization: Bearer fixtureBearerEncoded123"}}`, '{"error":{"message":"Authorization: [REDACTED]"}}'],
    [String.raw`{"error":{"message":"\u002d----BEGIN PRIVATE KEY-----\nZml4dHVyZVByaXZhdGU\n-----END PRIVATE KEY-----\nFooter."}}`, '{"error":{"message":"[REDACTED]\\nFooter."}}'],
    [String.raw`{"error":{"message":"\u002d----BEGIN RSA PRIVATE KEY-----\nZml4dHVyZVByaXZhdGU"}}`, '{"error":{"message":"[REDACTED]"}}'],
  ]
  const nextFrame = '\n{"message":"Footer remains","count":401}'
  for (const [raw, expected] of fixtures) {
    for (const suffix of ['', nextFrame]) {
      assert.equal(redactCodevalancheAgentUserFacingErrorText(raw + suffix), expected + suffix)
      for (const prefix of ['native_error_fixture: ', 'Error: ', 'native_error_fixture: Error: ', '\u001b[31mError: ', '[provider Error: ']) {
        assert.equal(redactCodevalancheAgentUserFacingErrorText(prefix + raw + suffix), prefix + expected + suffix)
      }
    }
  }
  const assignment = `native_error_fixture: ${fixtures[0][0]}`
  assert.equal(formatCodevalancheAgentUserFacingError(assignment), 'PASSWORD=[REDACTED] (rejected by server)')
  assert.equal(describeCodevalancheStudioAutomationRunFailure(assignment), 'PASSWORD=[REDACTED] (rejected by server) (native_error_fixture)')
})

test('S1: diagnostic assignment values beginning with operator characters have no code-only exemption', () => {
  for (const [raw, expected] of [
    ['PASSWORD=~hunter2', 'PASSWORD=[REDACTED]'],
    ['TOKEN==fixtureEqualsValue', 'TOKEN=[REDACTED]'],
    ['SECRET=>fixtureGreaterValue', 'SECRET=[REDACTED]'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    assert.equal(formatCodevalancheAgentUserFacingError(raw), expected)
    assert.equal(redactCodevalancheAgentStudioProjectionText(raw), raw, 'the model-output code guard remains unchanged')
  }
})

test('S1: diagnostic assignment values retain comma and backtick content until masking', () => {
  for (const [raw, expected] of [
    ['PASSWORD=hunter2,SecretSuffix (rejected by server)', 'PASSWORD=[REDACTED] (rejected by server)'],
    ['PASSWORD=`hunter2Secret`', 'PASSWORD=[REDACTED]'],
    ['PASSWORD=getToken(a,SecretSuffix)', 'PASSWORD=[REDACTED]'],
    ['TOKEN=getToken(a,b)', 'TOKEN=[REDACTED]'],
    ['API_KEY=~$Summer2026', 'API_KEY=[REDACTED]'],
  ]) assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
  assert.equal(redactCodevalancheAgentStudioProjectionText('PASSWORD=`hunter2Secret`'), 'PASSWORD=`hunter2Secret`', 'model-output policy is unchanged')
  assert.equal(redactCodevalancheAgentUserFacingErrorText('Native refused "PASSWORD=hunter2": retry.'), 'Native refused "PASSWORD=[REDACTED]": retry.', 'quoted prose with a colon is not a protocol key')
  const protocol = '{"PASSWORD=hunter2":"publicValue","count":401}'
  assert.equal(redactCodevalancheAgentUserFacingErrorText(protocol), protocol, 'valid JSON protocol keys remain byte-identical')
})

test('S1: JSON inside a secret assignment remains one value while protocol keys stay exact', () => {
  for (const [raw, expected] of [
    [`SECRET='{"value":"hunter2"}'`, "SECRET='[REDACTED]'"],
    [`TOKEN='["hunter2"]'`, "TOKEN='[REDACTED]'"],
    ['SECRET={"value":"hunter2"}', 'SECRET=[REDACTED]'],
    ['TOKEN=["hunter2"]', 'TOKEN=[REDACTED]'],
    [`Native refused SECRET='{"value":"hunter2"}' (rejected by server)`, "Native refused SECRET='[REDACTED]' (rejected by server)"],
    // AC5 U2: a balanced valid JSON container is one value even across lines; malformed text keeps T2.
    ['SECRET=   {\n  "value": "hunter2",\n  "nested": ["SecretSuffix"]\n} (rejected by server)', 'SECRET=   [REDACTED] (rejected by server)'],
    ["TOKEN=' \n[\"hunter2\"]\n ' - expired", "TOKEN='[REDACTED]' - expired"],
    [`SECRET='before{"value":"hunter2"}after'`, "SECRET='[REDACTED]'"],
    [`SECRET='before {"value":"hunter2"} after'`, "SECRET='[REDACTED]'"],
    [`TOKEN='before["hunter2"]after'`, "TOKEN='[REDACTED]'"],
    [`SECRET='before\n{"value":"hunter2"}\nafter'; TOKEN=getToken(a,b)`, "SECRET='[REDACTED]'; TOKEN=[REDACTED]"],
    [String.raw`SECRET="before{\"value\":\"hunter2\"}after"`, 'SECRET="[REDACTED]"'],
    [String.raw`SECRET=\"before{"value":"hunter2"}after\"`, String.raw`SECRET=\"[REDACTED]\"`],
    [String.raw`Native refused SECRET='before\' {"value":"hunter2"} after' (rejected by server)`, "Native refused SECRET='[REDACTED]' (rejected by server)"],
    ['TOKEN=getToken(a,{"value":"hunter2"})', 'TOKEN=[REDACTED]'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    const title = expected.split('\n')[0]
    assert.equal(formatCodevalancheAgentUserFacingError(raw), title)
    assert.equal(describeCodevalancheStudioAutomationRunFailure(`native_error_fixture: ${raw}`), `${title} (native_error_fixture)`)
  }
  const code = 'SECRET={"value":"hunter2"}; TOKEN=["hunter2"]'
  assert.equal(redactCodevalancheAgentStudioProjectionText(code), code)
  const protocol = '{"PASSWORD=hunter2":"publicValue","count":401}'
  assert.equal(redactCodevalancheAgentUserFacingErrorText(protocol), protocol)
})

test('AC5 U2: balanced valid JSON values are hidden completely while malformed containers retain repair lines', () => {
  for (const [raw, expected] of [
    ['SECRET={\n  "value": "hunter2"\n}', 'SECRET=[REDACTED]'],
    ['TOKEN=[\n"hunter2"\n]', 'TOKEN=[REDACTED]'],
    ['SECRET={"value":\n"hunter2"}', 'SECRET=[REDACTED]'],
    ['SECRET=' + JSON.stringify({ value: 'hunter2', nested: ['SecretSuffix', { text: 'brace } [ and escaped " quote' }] }, null, 2).replaceAll('\n', '\r\n') + '\r\nRetry later.', 'SECRET=[REDACTED]\r\nRetry later.'],
    ['SECRET={oops\nRetry later.', 'SECRET=[REDACTED]\nRetry later.'],
    ['TOKEN=[broken]\r\nRun `claude login` to fix.', 'TOKEN=[REDACTED]\r\nRun `claude login` to fix.'],
    ['SECRET={"value":hunter2}\nRetry later.', 'SECRET=[REDACTED]\nRetry later.'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    assert.equal(redactCodevalancheAgentUserFacingErrorText('native_error_fixture: ' + raw), 'native_error_fixture: ' + expected)
    assert.equal(redactCodevalancheAgentUserFacingErrorText(JSON.stringify({ message: raw, count: 401 })), JSON.stringify({ message: expected, count: 401 }))
  }
  const protocol = '{\n "PASSWORD=hunter2": "publicValue", "count": 401\n}'
  assert.equal(redactCodevalancheAgentUserFacingErrorText(protocol), protocol)
  for (const policy of ['owner', 'provider', 'api'] as const) {
    const code = 'SECRET={\n "value": "hunter2"\n};\nTOKEN=[\n"hunter2"\n]'
    assert.equal(redactSecretLikeJsonLines(code, { policy }), code, policy)
  }
})

test('shared error redaction masks complete and truncated private keys before presentation limits', () => {
  for (const [raw, expected] of [
    ['Native refusal.\n-----BEGIN PRIVATE KEY-----\nZml4dHVyZVByaXZhdGU\n-----END PRIVATE KEY-----\nFooter.', 'Native refusal.\n[REDACTED]\nFooter.'],
    ['Native refusal.\n-----BEGIN RSA PRIVATE KEY-----\n' + 'Zml4dHVyZVByaXZhdGU'.repeat(180), 'Native refusal.\n[REDACTED]'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    const json = JSON.stringify({ error: { code: 'native_error_fixture', message: raw } })
    const redactedJson = JSON.stringify({ error: { code: 'native_error_fixture', message: expected } })
    assert.equal(redactCodevalancheAgentUserFacingErrorText(json), redactedJson, 'JSON error keys and syntax survive private-key masking')
    const nextFrame = '\n{"message":"Footer remains","count":401}'
    assert.equal(redactCodevalancheAgentUserFacingErrorText(json + nextFrame), redactedJson + nextFrame, 'a truncated key inside a JSON value cannot consume the next frame')
    assert.equal(redactCodevalancheAgentUserFacingErrorText(JSON.stringify(JSON.parse(json), null, 2)), JSON.stringify(JSON.parse(redactedJson), null, 2), 'structured error whitespace remains intact')
  }
})

test('AC4 T1: assigned private keys are masked as complete blocks before clipping, with native suffixes intact', () => {
  for (const [label, type] of [['SECRET=', ''], ['JWT_SECRET=\t ', 'RSA '], ['TOKEN= \t', 'EC ']]) {
    const header = `-----BEGIN ${type}PRIVATE KEY-----`
    const ending = `-----END ${type}PRIVATE KEY-----`
    const body = 'MIIEAC4SyntheticPrivateBodyOnly'.repeat(160)
    for (const [raw, expected] of [
      [label + header + '\r\n' + body + '\r\n' + ending + '\r\nRun `claude login` to fix.\r\nSee docs.', label + '[REDACTED]\r\nRun `claude login` to fix.\r\nSee docs.'],
      [label + header + '\n' + body, label + '[REDACTED]'],
    ]) {
      assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
      const json = JSON.stringify({ error: { code: 'native_error_fixture', message: raw }, count: 401 })
      assert.equal(redactCodevalancheAgentUserFacingErrorText(json), JSON.stringify({ error: { code: 'native_error_fixture', message: expected }, count: 401 }))
      assert.equal(redactCodevalancheAgentUserFacingErrorText('native_error_fixture: ' + raw).slice(0, 2_000), 'native_error_fixture: ' + expected)
    }
  }
})

test('AC4 T2: unquoted diagnostic spans end at CR/LF or ANSI and retain repair instructions byte for byte', () => {
  const repair = 'Run `claude login` to fix.\nSee docs.'
  for (const [raw, expected] of [
    [`Missing TOKEN=\u001b[33m<unset>\u001b[0m\n${repair}`, `Missing TOKEN=\u001b[33m[REDACTED]\u001b[0m\n${repair}`],
    // A line break ends unquoted text and the repair suffix stays exact. An open bracket keeps
    // a space inside the value (`(my hunter2 phrase)`, integration 7 Oct); the line break still ends it.
    ['PASSWORD=( see above\nRetry later.', 'PASSWORD=[REDACTED]\nRetry later.'],
    ['TOKEN=[ see above\r\nRetry later.\r\nSee docs.', 'TOKEN=[REDACTED]\r\nRetry later.\r\nSee docs.'],
    ['SECRET={ see above\rRetry later.', 'SECRET=[REDACTED]\rRetry later.'],
    [`TOKEN=fixtureValue\u001b[0m\n${repair}`, `TOKEN=[REDACTED]\u001b[0m\n${repair}`],
    [`TOKEN=\n${repair}`, `TOKEN=\n${repair}`],
    [`\u001b[31mPASSWORD=fixtureValue\u001b[0m\n${repair}`, `\u001b[31mPASSWORD=[REDACTED]\u001b[0m\n${repair}`],
    // An escaped newline continues the value, up to the next ordinary space/newline
    // (inside an open bracket, up to the end of the continued line).
    ['PASSWORD=\\\nRun `claude login` to fix.', 'PASSWORD=[REDACTED] `claude login` to fix.'],
    ['PASSWORD=(value\\\r\nRetry later.', 'PASSWORD=[REDACTED]'],
    ['TOKEN=fixtureValue\\\u001b[0m\nRetry later.', 'TOKEN=[REDACTED]\u001b[0m\nRetry later.'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    assert.equal(redactCodevalancheAgentUserFacingErrorText('native_error_fixture: ' + raw), 'native_error_fixture: ' + expected)
    assert.equal(redactCodevalancheAgentUserFacingErrorText(JSON.stringify({ message: raw })), JSON.stringify({ message: expected }))
  }
  const modelCode = 'PASSWORD=( see above\nRetry later.\nTOKEN=getToken(a,b); SECRET=settings.SECRET;'
  assert.equal(redactCodevalancheAgentStudioProjectionText(modelCode), modelCode)
})

test('AC5 U3: internal CSI and escaped newlines remain inside a diagnostic value without exposing suffix bytes', () => {
  for (const [raw, expected, title] of [
    // The reset inside the masked value still follows it, so the colour cannot bleed.
    ['PASSWORD=ab\u001b[0mcd', 'PASSWORD=[REDACTED]\u001b[0m', 'PASSWORD=[REDACTED]'],
    ['PASSWORD=hun\u001b[Kter2', 'PASSWORD=[REDACTED]', 'PASSWORD=[REDACTED]'],
    ['TOKEN=abc\\\ndef', 'TOKEN=[REDACTED]', 'TOKEN=[REDACTED]'],
    ['TOKEN=abc\\\r\ndef\r\nRetry later.', 'TOKEN=[REDACTED]\r\nRetry later.', 'TOKEN=[REDACTED]'],
    ['TOKEN=abc def\nRetry later.', 'TOKEN=[REDACTED] def\nRetry later.', 'TOKEN=[REDACTED] def'],
    ['TOKEN=abc\ndef\nRetry later.', 'TOKEN=[REDACTED]\ndef\nRetry later.', 'TOKEN=[REDACTED]'],
    ['PASSWORD=\u001b[33mab\u001b[0mcd\u001b[0m\nRetry later.', 'PASSWORD=\u001b[33m[REDACTED]\u001b[0m\nRetry later.', 'PASSWORD=[REDACTED]'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    assert.equal(redactCodevalancheAgentUserFacingErrorText('native_error_fixture: ' + raw), 'native_error_fixture: ' + expected)
    assert.equal(redactCodevalancheAgentUserFacingErrorText(JSON.stringify({ message: raw, count: 401 })), JSON.stringify({ message: expected, count: 401 }))
    assert.equal(formatCodevalancheAgentUserFacingError(raw), title)
  }
})

test('AC4 T2: colored redaction markers remain idempotent across diagnostic and existing serialization policies', () => {
  const marker = 'TOKEN=\u001b[33m[REDACTED]\u001b[0m\nRun `claude login` to fix.'
  for (const policy of ['owner', 'provider', 'api', 'diagnostic'] as const) {
    assert.equal(redactSecretLikeJsonLines(marker, { policy }), marker)
    const raw = 'TOKEN=\u001b[33mrealFixtureValue\u001b[0m'
    assert.equal(redactSecretLikeJsonLines(raw, { policy }).includes('realFixtureValue'), false)
    const suffix = 'TOKEN=\u001b[33m[REDACTED]realFixtureSuffix\u001b[0m'
    assert.equal(redactSecretLikeJsonLines(suffix, { policy }).includes('realFixtureSuffix'), false, 'a marker prefix cannot immunize a secret suffix')
    const prefix = 'TOKEN=\u001b[33mrealFixturePrefix[REDACTED]\u001b[0m'
    assert.equal(redactSecretLikeJsonLines(prefix, { policy }).includes('realFixturePrefix'), false, 'only the exact marker is idempotent')
  }
})

test('AC5 U4: exact compound SGR markers retain bytes through every serialization policy', () => {
  for (const parameters of ['31', '1;31', '38;5;196', '001;031;196']) {
    const marker = `PASSWORD=\u001b[${parameters}m[REDACTED]\u001b[0m; Retry later.`
    const json = JSON.stringify({ message: marker, count: 401 })
    for (const policy of ['owner', 'provider', 'api', 'diagnostic'] as const) {
      assert.equal(redactSecretLikeJsonLines(marker, { policy }), marker, `${policy}: ${parameters}`)
      assert.equal(redactSecretLikeJsonLines(json, { policy }), json, `${policy}: JSON ${parameters}`)
      assert.equal(redactSecretLikeJsonLines(redactSecretLikeJsonLines(marker, { policy }), { policy }), marker)
    }
  }
})

test('AC5 U4: malformed or non-SGR controls cannot exempt a marker-shaped value', () => {
  for (const raw of ['PASSWORD=\u001b[8675309m[REDACTED]', 'PASSWORD=\u001b[1234m[REDACTED]', 'PASSWORD=\u001b[K[REDACTED]']) {
    for (const policy of ['owner', 'provider', 'api', 'diagnostic'] as const) {
      assert.equal(redactSecretLikeJsonLines(raw, { policy }), 'PASSWORD=[REDACTED]', `${policy}: ${JSON.stringify(raw)}`)
    }
  }
  for (const raw of ['PASSWORD=\u001b[31mrealFixturePrefix[REDACTED]\u001b[0m', 'PASSWORD=\u001b[31m[REDACTED]realFixtureSuffix\u001b[0m']) {
    for (const policy of ['owner', 'provider', 'api', 'diagnostic'] as const) {
      assert.equal(redactSecretLikeJsonLines(raw, { policy }).includes('realFixture'), false, `${policy}: marker is not payload immunity`)
    }
  }
})

test('shared error redaction retains short-token masking and all native credential value families', () => {
  for (const token of ['sk-123456', 'ghp_123456', 'AIza123456', 'ya29.fixtureGoogleOAuthToken123', 'GOCSPX-fixture123', '1//fixtureGoogleRefreshToken123']) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(`Native diagnostic value "${token}" stays hidden.`), 'Native diagnostic value "[REDACTED]" stays hidden.', token)
  }
})

test('control: ordinary provider error prose remains unchanged', () => {
  const prose = 'Could not open the selected project folder.'
  assert.equal(redactCodevalancheAgentUserFacingErrorText(prose), prose)
  assert.equal(formatCodevalancheAgentUserFacingError(prose), prose)
})

test('R08 D1: existing variable assignment redaction preserves the name and its spacing', () => {
  for (const name of ['OPENAI_API_KEY', 'TOKEN', 'custom_password']) {
    const value = 'synthetic-value-only'
    const source = `Provider failed: ${name} \t=  ${value}; retry later.`
    const redacted = redactCodevalancheAgentUserFacingErrorText(source)
    assert.equal(redacted, `Provider failed: ${name} \t=  [REDACTED]; retry later.`)
    assert.ok(!redacted.includes(value))
    assert.equal(formatCodevalancheAgentUserFacingError(source), redacted)
  }
})

test('control: existing key-shaped token hiding still applies', () => {
  assert.equal(redactCodevalancheAgentUserFacingErrorText('value sk-syntheticFixture12345'), 'value [REDACTED]')
  assert.equal(redactCodevalancheAgentUserFacingErrorText('value ghp_syntheticFixture12345'), 'value [REDACTED]')
})

test('integration 7 Oct: a space or semicolon inside an open bracket stays inside the diagnostic value', () => {
  for (const [raw, expected] of [
    ["SECRET={'value': 'hunter2'}", 'SECRET=[REDACTED]'],
    ["Error: config SECRET={'api': 'hunter2', 'x': 1} rejected", 'Error: config SECRET=[REDACTED] rejected'],
    ['SECRET={value: hunter2}', 'SECRET=[REDACTED]'],
    ['PASSWORD=(my hunter2 phrase) was refused', 'PASSWORD=[REDACTED] was refused'],
    ['TOKEN=[abc hunter2]', 'TOKEN=[REDACTED]'],
    ['SECRET={"a": 1, "b": "hunter2"', 'SECRET=[REDACTED]'],
    ['PASSWORD=(a;hunter2)', 'PASSWORD=[REDACTED]'],
  ]) {
    assert.equal(redactCodevalancheAgentUserFacingErrorText(raw), expected)
    assert.doesNotMatch(redactCodevalancheAgentUserFacingErrorText(JSON.stringify({ message: raw })), /hunter2/u)
  }
})

test('integration 7 Oct: a reset inside a masked coloured value is kept after the marker', () => {
  assert.equal(redactCodevalancheAgentUserFacingErrorText('Missing TOKEN=\u001b[33m<unset>\u001b[0m.'), 'Missing TOKEN=\u001b[33m[REDACTED]\u001b[0m')
})

test('integration 7 Oct: colour-dense diagnostics are redacted in linear time', () => {
  const chunk = '\u001b[32m.\u001b[0m '
  const dense = chunk.repeat(Math.ceil(2_000_000 / chunk.length))
  const started = performance.now()
  assert.equal(redactSecretLikeJsonLines(dense + 'TOKEN=hunter2', { policy: 'diagnostic' }).endsWith('TOKEN=[REDACTED]'), true)
  // Quadratic re-scanning took minutes here; a linear pass takes milliseconds.
  assert.ok(performance.now() - started < 3_000, `2 MB of colour codes took ${Math.round(performance.now() - started)} ms`)
})

test('integration 7 Oct: a private-key opener clipped at the stderr line budget never lets the body through', () => {
  for (const split of ['-----BEGIN PRIV', '-----BEGIN ', '-----BEG', '-----BEGIN RSA PRIVATE KEY---']) {
    const header = '-----BEGIN PRIVATE KEY-----'.startsWith(split) ? '-----BEGIN PRIVATE KEY-----' : '-----BEGIN RSA PRIVATE KEY-----'
    const tail = createExternalAgentDiagnosticTail()
    let emitted = tail.append('L'.repeat(8_100) + ' SECRET=' + split)
    emitted += tail.append(header.slice(split.length) + '\nMIIEbodyFixture\n-----END PRIVATE KEY-----\nRepair suffix.\n')
    emitted += tail.finish()
    assert.doesNotMatch(emitted + tail.text(), /MIIEbodyFixture/u, split)
    assert.match(emitted, /SECRET=\[REDACTED\]\nRepair suffix\.\n$/u, split)
  }
})
