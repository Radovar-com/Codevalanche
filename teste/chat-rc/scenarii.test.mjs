import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { returnScenario, draftScenario, composerScenario, scenarioDocument, missionScenarioId, missionRules } from './scenarii.mjs'

test('ambele binare Windows acceptă exact datele probei de revenire', () => {
  const fixtures = (process.env.CHAT_RC_FIXTURES ?? '').split(path.delimiter).filter(Boolean)
  assert.equal(fixtures.length,2,'Provide both extracted Windows fixture executables in CHAT_RC_FIXTURES')
  for (const [index,exe] of fixtures.entries()) for (const scenario of [returnScenario,draftScenario,composerScenario]) {
    const dir = mkdtempSync(path.join(tmpdir(),'cv-mission-'))
    const {workers,rules,code} = scenario
    writeFileSync(path.join(dir,'scenario.json'),JSON.stringify(scenarioDocument('chatrc-compatibility-' + index,missionScenarioId,workers,missionRules(rules))))
    const outcome=spawnSync(exe,['app-server','--stdio'],{cwd:dir,input:'',encoding:'utf8',env:{...process.env,CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_DIR:dir}})
    assert.equal(outcome.error,undefined)
    assert.equal(outcome.status,0,path.basename(path.dirname(path.dirname(exe))) + '/' + code + ': ' + (outcome.stderr ?? ''))
  }
})
