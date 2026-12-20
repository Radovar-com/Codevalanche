import { readFileSync } from 'node:fs'
import path from 'node:path'
const request=JSON.parse(readFileSync(0,'utf8'))
const env={...process.env,
  CODEVALANCHE_IMPORT_CLAUDE_PROJECTS_DIR:request.roots.claude,
  CODEVALANCHE_IMPORT_CODEX_SESSIONS_DIR:request.roots.codex,
  CODEVALANCHE_IMPORT_CURSOR_USER_DIR:request.roots.cursor,
  CODEVALANCHE_DESKTOP_SETTINGS_PATH:path.join(request.roots.profile,'settings.json'),
}
if(request.command==='state'){
  const {saveConversationImportState}=await import('../../lib/desktop/conversation-import/conversationImportStateStore.ts')
  await saveConversationImportState(request.state,env)
  process.stdout.write(readFileSync(path.join(request.roots.profile,'conversation-imports.json'),'utf8'))
}else if(request.command==='archive-plan'){
  const {buildCodevalancheArchiveSweepPlan}=await import('../../lib/desktop/automations/codevalancheDesktopArchiveAutomation.ts')
  process.stdout.write(JSON.stringify(buildCodevalancheArchiveSweepPlan(request.input)))
}else throw new Error('Unknown FN4 oracle command')
