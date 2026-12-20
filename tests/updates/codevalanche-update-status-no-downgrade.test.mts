import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheDesktopUpdateStatus,
  compareCodevalancheDesktopVersions,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

/**
 * H-L6-10 (CF16 update) - constructorul legacy al starii de update (`buildCodevalancheDesktopUpdateStatus`, folosit de
 * `GET /api/codevalanche-desktop/update/status` pentru insigna din `GlobalSidebar` pe paginile non-Studio) declara
 * `available: true` / `status: "update_available"` si pentru o versiune MAI VECHE, cat timp commit-ul din feed difera de
 * cel curent (`codevalancheDesktopUpdateStatus.ts:133-136`: `... || (hasComparableCommits && latestCommit !== currentCommit)`).
 * Exemplu real: build-ul de dezvoltare 0.2.8480-dev-a10c5b308963 fata de feed-ul public 0.2.7820 => "update available: 0.2.7820"
 * (un downgrade). Calea de DESCARCARE refuza corect downgrade-ul (`selectCodevalancheDesktopUpdateCandidate`:
 * `compare <= 0 => null`), deci insigna promite ceva ce butonul nu face. Comparatia de versiuni in sine e corecta
 * (`-1`); defectul e clauza de commit.
 *
 * Severitate ⚪: insigna e ascunsa in shell-ul desktop Studio (`GlobalSidebar.tsx`: `isCodevalancheStudioDesktopShell => null`).
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --test --test-concurrency=1 tests/updates/codevalanche-update-status-no-downgrade.test.mts
 */

test("CONTROL: aceeasi versiune si acelasi commit => nicio actualizare; o versiune mai noua => actualizare", () => {
  const same = buildCodevalancheDesktopUpdateStatus({ currentVersion: "0.2.7820", latestVersion: "0.2.7820", currentCommit: "0123456789ab", latestCommit: "0123456789ab" })
  assert.equal(same.available, false)
  const newer = buildCodevalancheDesktopUpdateStatus({ currentVersion: "0.2.7820", latestVersion: "0.2.7900", currentCommit: "aaaaaaaaaaaa", latestCommit: "aaaaaaaaaaaa" })
  assert.equal(newer.available, true)
})

test("CONTROL: comparatia de versiuni vede un sufix de dezvoltare ca versiune mai noua (0.2.8480-dev-... > 0.2.7820)", () => {
  assert.equal(compareCodevalancheDesktopVersions("0.2.8480-dev-a10c5b308963", "0.2.7820"), -1)
})

test("o versiune mai VECHE din feed nu e oferita ca actualizare, indiferent de commit", () => {
  const status = buildCodevalancheDesktopUpdateStatus({
    currentVersion: "0.2.8480-dev-a10c5b308963",
    latestVersion: "0.2.7820",
    currentCommit: "a10c5b308963",
    latestCommit: "0123456789ab",
  })
  assert.equal(status.available, false, `status=${status.status}, latestVersion=${status.latestVersion}: un downgrade e prezentat ca update`)
})
