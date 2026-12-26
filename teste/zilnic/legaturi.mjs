// În modul de probă aplicația refuză un profil în care a rămas o legătură spre alt folder, iar unele le lasă chiar ea.
// Un om nu întâlnește refuzul, deci proba le scoate înaintea următoarei porniri, numai din profilul ei.
import { readdirSync, readlinkSync, unlinkSync } from 'node:fs'
import path from 'node:path'

/** Scoate numai legătura. Nu intră niciodată în ea, deci ce se află la celălalt capăt rămâne neatins. */
export function scoateLegaturile(folder) {
  const scoase = [], deCitit = [folder]
  while (deCitit.length) {
    const acesta = deCitit.pop()
    let randuri
    try { randuri = readdirSync(acesta, { withFileTypes: true }) } catch (cauza) { if (cauza.code === 'ENOENT') continue; throw cauza }
    for (const rand of randuri) {
      const cale = path.join(acesta, rand.name)
      if (rand.isSymbolicLink()) {
        let catre = '?'
        try { catre = readlinkSync(cale) } catch { /* o legătură de alt fel; se scoate la fel */ }
        unlinkSync(cale)
        scoase.push({ cale: path.relative(folder, cale), catre })
      } else if (rand.isDirectory()) deCitit.push(cale)
    }
  }
  return scoase
}
