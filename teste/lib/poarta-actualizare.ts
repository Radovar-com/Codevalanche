// Proba porții de actualizare pe aplicația instalată (26 nov 2026, rescrisă 27 nov).
//
// De ce există: „Restart to update” a fost refuzat de fiecare dată în 1.1.74 și 1.1.75.
// Numărătorul care spune „ce mai rulează” nu era legat în Rust, deci primul pas al butonului,
// `updates.observeRestart`, răspundea mereu `update_activity_unavailable`. Testele treceau,
// pentru că întrebau un server fals care zicea „idle”.
//
// Ce se întreabă aici: exact primul pas pe care îl face butonul, prin puntea ferestrei
// (`window.codevalancheDesktop.updates.observeRestart`). Nu cere o actualizare descărcată și nu
// pornește nimic: aplicația doar spune dacă știe ce mai rulează. Ruta internă a numărătorului
// (`/api/codevalanche-desktop/update/idle`) nu poate fi citită din fereastră (e rezervată
// apelanților nativi), de aceea proba nu o mai întreabă pe ea.

export const SCHEMA_OBSERVARE = "codevalanche.update-restart-activity@1"
export const NECUNOSCUT = "update_activity_unavailable"

export type RaspunsObservare = { ok?: unknown; error?: unknown; observation?: unknown } | { eroare: string } | null
export type VerdictObservare = {
  fel: "stie-liber" | "stie-ocupat" | "nu-stie" | "forma-gresita" | "necitit"
  ok: boolean
  descriere: string
}

/** Ce răspuns al primului pas din „Restart to update” lasă repornirea să continue. */
export function verdictObservare(raspuns: RaspunsObservare, schema = SCHEMA_OBSERVARE): VerdictObservare {
  if (!raspuns || typeof raspuns !== "object") return { fel: "necitit", ok: false, descriere: "puntea ferestrei nu a răspuns nimic" }
  if ("eroare" in raspuns) return { fel: "necitit", ok: false, descriere: `puntea ferestrei nu a putut fi chemată: ${raspuns.eroare}` }
  if (raspuns.ok !== true) {
    if (raspuns.error === NECUNOSCUT) {
      return { fel: "nu-stie", ok: false, descriere: "aplicația nu știe ce mai rulează (update_activity_unavailable): „Restart to update” și instalarea la închidere sunt refuzate" }
    }
    return { fel: "necitit", ok: false, descriere: `primul pas al repornirii a fost refuzat cu alt motiv: ${String(raspuns.error)}` }
  }
  const o = raspuns.observation
  if (!o || typeof o !== "object" || Array.isArray(o)) return { fel: "forma-gresita", ok: false, descriere: "răspunsul spune „ok”, dar nu poartă nicio observație" }
  const obs = o as Record<string, unknown>
  if (obs.schema !== schema || typeof obs.nonce !== "string" || !/^[a-f0-9]{48}$/u.test(obs.nonce)
    || typeof obs.fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(obs.fingerprint)
    || !Number.isSafeInteger(obs.activeTaskCount) || Number(obs.activeTaskCount) < 0) {
    return { fel: "forma-gresita", ok: false, descriere: "observația nu are forma pe care o citește butonul de repornire" }
  }
  const cate = Number(obs.activeTaskCount)
  return cate === 0
    ? { fel: "stie-liber", ok: true, descriere: "aplicația știe ce mai rulează: nimic; repornirea pentru actualizare poate continua" }
    : { fel: "stie-ocupat", ok: true, descriere: `aplicația știe ce mai rulează: ${cate} lucru(ri); repornirea ar întreba omul, nu ar fi refuzată` }
}
