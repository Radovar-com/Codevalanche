import { access } from 'node:fs/promises'
import path from 'node:path'
import { getEnvironment } from '../../config/environment.ts'

/** Runs before workspace readers when the profile has durable turn history. */
export async function recoverAgentTurnsOnWorkspaceOpen(workspaceRoot:string,env:Readonly<Record<string,string|undefined>>=getEnvironment()) {
  const profile=env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  if (!profile || !path.isAbsolute(profile)) return null
  try { await access(/*turbopackIgnore: true*/ path.join(profile,'agent-turns')) } catch(error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return null
    throw error
  }
  const { requestAgentTurnJournal }=await import('../../desktop/agentTurnJournal.ts')
  return (await requestAgentTurnJournal({workspaceRoot,action:'recover',env})).recovery??null
}
