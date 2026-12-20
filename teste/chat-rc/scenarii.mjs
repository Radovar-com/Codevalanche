export function scenarioDocument(runId, scenarioId, workers, rules) {
  return { schema:'CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_V1', runId, scenarioId, mode:'normal', workers, rules }
}
export const markers = { normal:'MISSION_FIXTURE_OK', long:'MISSION_FIXTURE_LONG:' }

export const returnScenario = {
  code:'R',
  workers:[{title:'Alfa',instructions:'QA_ALFA_START_LONG Start the Alfa thread.'},{title:'Beta',instructions:'QA_BETA_PAS Start the Beta thread.'}],
  rules:[{contains:'QA_ALFA_START_LONG',mode:'long'}],
}
export const draftScenario = {
  code:'K',
  workers:[{title:'Lucru',instructions:'QA_CIORNA_HOLD Keep working until stopped.'},{title:'Alt',instructions:'QA_CIORNA_ALT Short.'}],
  rules:[{contains:'QA_CIORNA_HOLD',mode:'silent'}],
}
export const composerScenario = {
  code:'C',
  workers:[{title:'Export',instructions:'QA_E_HOLD. Keep working until stopped.'},{title:'Raport PDF',instructions:'QA_E_DONE. Deliver the report.'}],
  rules:[{contains:'QA_E_HOLD',mode:'silent'},{contains:'QA_COR_C0_HOLD',mode:'silent'}],
}

export const missionScenarioId = 'T409'
export function missionRules(rules) {
  return [
    {contains:'This message is from the app, not the owner.',mode:'normal'},
    {contains:'Codevalanche: a message from the conversation',mode:'normal'},
    {contains:'QA_DELEGATE_T409',mode:'delegate'},
    ...rules,
  ]
}
