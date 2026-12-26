// Aplicația pornește singură agenții pe care îi găsește pe calculator. În probă are voie să vadă numai agenții de probă:
// cei adevărați ar lucra pe contul omului și ar lăsa urme în profilul probei.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const AGENTI = ['agy', 'amp', 'antigravity', 'claude', 'codex', 'copilot', 'cursor-agent', 'droid', 'gemini', 'goose', 'kimi', 'lms', 'ollama', 'opencode', 'pi', 'qwen']

/** Folderele din Path care nu stau în profilul omului; acolo se instalează agenții lui. */
export function faraFoldereleOmului(cale, acasa = homedir(), cai = path) {
  const aOmului = `${cai.resolve(acasa).toLowerCase()}${cai.sep}`
  return cale.split(cai.delimiter).map(folder => folder.replaceAll('"', '').trim())
    .filter(folder => folder && !`${cai.resolve(folder).toLowerCase()}${cai.sep}`.startsWith(aOmului))
}

/** Agenții adevărați rămași la vedere, cu tot cu locul lor. */
export function agentiAdevarati(foldere, terminatii = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com', '.ps1', ''] : ['']) {
  return foldere.flatMap(folder => AGENTI.flatMap(nume => terminatii.map(terminatie => path.join(folder, `${nume}${terminatie}`))))
    .filter(program => existsSync(program))
}

/** Ce vede aplicația de probă, în afara agenților de probă. Se oprește dacă ar vedea unul adevărat. */
export function foldereleSistemului(caleaCalculatorului) {
  const foldere = process.platform === 'win32' ? faraFoldereleOmului(caleaCalculatorului) : ['/usr/local/bin', '/usr/bin', '/bin']
  const gasiti = agentiAdevarati(foldere)
  if (gasiti.length) throw new Error(`proba s-a oprit: aplicația ar porni agenți adevărați de pe acest calculator: ${gasiti.join(', ')}`)
  return foldere
}
