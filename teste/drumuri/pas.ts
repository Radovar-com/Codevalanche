import { test, type TestInfo } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { StachetaApp } from '../stacheta/aplicatie.ts'

/**
 * One step of a daily journey: what was done, what was expected, a screenshot, passed or failed.
 * The runner turns these annotations into DRUMURI\<versiune>\REZULTAT.md.
 */
export async function pas<T>(info: TestInfo, app: StachetaApp, nume: string, asteptat: string, fn: () => Promise<T>): Promise<T> {
  const folder = path.join(process.env.STACHETA_REZULTATE ?? info.outputDir, 'capturi')
  await mkdir(folder, { recursive: true })
  const index = info.annotations.filter(a => a.type === 'pas').length + 1
  const agent = /\((Codex|Claude|Antigravity)\)$|pe (Codex|Claude|Antigravity)$/u.exec(info.title)
  const slug = `${info.title.slice(0, 7).replace(/\W+/gu, '')}${agent ? '-' + (agent[1] ?? agent[2]) : ''}`
  const shot = path.join(folder, `${slug}-${String(index).padStart(2, '0')}.png`)
  const record = (ok: boolean, observat: string) => info.annotations.push({ type: 'pas', description: JSON.stringify({ nume, asteptat, ok, observat, captura: path.basename(shot) }) })
  try {
    const result = await test.step(nume, fn)
    await app.page.screenshot({ path: shot }).catch(() => {})
    const note = result && typeof result === 'object' && 'inRaport' in result ? JSON.stringify(result) : ''
    record(true, note)
    return result
  } catch (cause) {
    await app.page.screenshot({ path: shot }).catch(() => {})
    record(false, String(cause instanceof Error ? cause.message : cause).replace(/\u001b\[[0-9;]*m/gu, '').split('\n')[0]!.slice(0, 300))
    throw cause
  }
}
