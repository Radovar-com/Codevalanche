"use client"

import { Checkbox } from "@/components/ui/checkbox"
import { Choice } from "../Choice"
import { Button } from "@/components/ui/button"
import "../art-palette.css"
import { useEffect, useState } from "react"
import { arcadeShell, createArcadeTranslator, type ArcadeTranslator } from "../i18n.ts"
import { arcadeIds } from "../api.ts"
import type { ArcadeTitleId } from "../api.ts"
import type { ArcadeRank, ArcadeRanks } from "../rank.ts"
import { useArcadeScores } from "./useArcadeScores.ts"
import styles from "./Scores.module.css"


type Scores = ReturnType<typeof useArcadeScores>
type ArcadeScoresProps = {
  scores: Scores
  translate?: ArcadeTranslator
  play?: (id: ArcadeTitleId)=>void
  initialGame: ArcadeTitleId
  names: Record<ArcadeTitleId, string>
  locale: string
}

const scoresCopy = (locale: string) => arcadeShell(locale).scores

function Cup() {
  return (
    <svg aria-hidden="true" viewBox="0 0 124 120" className={styles.cup} fill="none">
      <path d="M37 33H19C20 52 28 66 48 65M87 33h18C103 52 96 66 76 65" stroke="var(--arc-art-amber-5)" strokeWidth="7" strokeLinejoin="round" />
      <path d="M55 64h14l2 19 10 5 1 5H42l1-5 10-5z" fill="var(--arc-art-amber-2)" />
      <path d="M58 67h5v17l-15 5 9-7z" fill="var(--arc-art-yellow-20)" />
      <path d="M33 26h58c0 26-9 49-29 49S33 52 33 26Z" fill="var(--arc-art-amber-12)" />
      <path d="M33 26h45c-1 27-9 42-24 47Q35 65 33 26Z" fill="var(--arc-art-amber-45)" />
      <path d="M42 34q0 12 6 22" stroke="var(--arc-art-yellow-56)" strokeWidth="4" strokeLinecap="round" />
      <path d="m62 35 4 9 9 1-7 7 2 9-8-5-8 5 2-9-7-7 9-1z" fill="var(--arc-art-orange-8)" />
      <rect x="30" y="21" width="64" height="9" rx="4" fill="var(--arc-art-yellow-31)" />
      <path d="M42 90h40q4 0 4 5v8H38v-8q0-5 4-5Z" fill="var(--arc-art-violet-51)" />
      <rect x="33" y="100" width="58" height="6" rx="3" fill="var(--arc-art-violet-41)" />
      <path d="m15 65 3 8 8 3-8 3-3 8-3-8-8-3 8-3zM101 6l2 5 6 2-6 2-2 6-2-6-5-2 5-2z" fill="var(--arc-art-violet-66)" />
      <path d="m103 70 3 10 10 3-10 3-3 10-3-10-10-3 10-3zM21 5l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" fill="var(--arc-art-jade-26)" />
    </svg>
  )
}

function Records({ scores, id, t }: { scores: Scores; id: ArcadeTitleId; t: ArcadeTranslator }) {
  const fmt = t.number
  const p = scores.state.personal[id]
  const stats = [
    [t("arcade.scores.rounds"), p?.rounds ?? 0],
    [t("arcade.scores.wins"), p?.wins ?? 0],
    [t("arcade.scores.last"), p?.last],
  ] as const
  return (
    <section className={styles.card}>
      <div className={styles.hero}>
        <div>
          <h3>{t("arcade.scores.best")}</h3>
          <strong>{p ? fmt(p.high.score) : "—"}</strong>
          <p>{!p ? (t("arcade.scores.first")) :
            p.high.mode === "daily" ? (t("arcade.scores.daily")) :
            p.high.level > 0 ? t("arcade.scores.level",{level:p.high.level}) : (t("arcade.scores.points"))}</p>
        </div>
        <Cup />
      </div>
      <dl className={styles.stats}>
        {stats.map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value === undefined ? "—" : fmt(value)}</dd></div>
        ))}
      </dl>
      {p && p.high.score < 1_000_000_000 && (
        <div className={styles.target}>
          <span>{t("arcade.scores.target")}</span>
          <b>{fmt(p.high.score + 1)} {t("arcade.scores.pts")}</b>
        </div>
      )}
      <p className={styles.note}>{scores.state.saved
        ? (t("arcade.scores.saved"))
        : (t("arcade.scores.session"))}</p>
    </section>
  )
}

function RankingRow({ row, locale }: { row: ArcadeRank; locale: string }) {
  const fmt = new Intl.NumberFormat(locale).format
  return (
    <tr className={row.mine ? styles.mine : undefined}>
      <td>#{fmt(row.rank)}</td>
      <td><bdi>{row.alias}</bdi>{row.mine && <span className={styles.you}> {scoresCopy(locale).you}</span>}</td>
      <td>{row.level > 0 ? fmt(row.level) : "—"}</td>
      <td>{fmt(row.score)}</td>
    </tr>
  )
}

function Board({ board, locale }: { board: ArcadeRanks; locale: string }) {
  const copy = scoresCopy(locale)
  const outside = board.me && !board.rows.some(r => r.mine) ? board.me : null
  if (!board.rows.length && !outside) {
    return <p className={styles.empty}>{copy.noPublicScoresFor}</p>
  }
  return (
    <div className={styles.scroll}>
      <table className={styles.table}>
        <thead>
          <tr>{copy.columns
            .map(label => <th key={label} scope="col">{label}</th>)}</tr>
        </thead>
        <tbody>{board.rows.map(row => <RankingRow key={row.alias} row={row} locale={locale} />)}</tbody>
        {outside && <tfoot><RankingRow row={outside} locale={locale} /></tfoot>}
      </table>
    </div>
  )
}

function Withdrawal({ scores, locale }: { scores: Scores; locale: string }) {
  const copy = scoresCopy(locale)
  const [confirm, setConfirm] = useState<Scores["store"]>()
  const { store, state } = scores
  if (state.leaving) return <p role="status">{copy.removingPublicScores}</p>
  if (state.closed) return <p className={styles.success} role="status">
    {copy.yourPublicScoresWere}
  </p>
  if (state.mode === "withdrawing") {
    return <div className={styles.stack}>
      <p role="alert">{copy.sharingIsOffRemoval}</p>
      {state.online && <Button variant="native" size="unstyled" type="button" className={styles.secondary} onClick={() => void store.withdraw()}>
        {copy.retryWithdrawal}
      </Button>}
    </div>
  }
  if (!state.online) return null
  if (confirm !== store) return <Button variant="native" size="unstyled" type="button" className={styles.link} onClick={() => setConfirm(store)}>
    {state.mode === "active" ? copy.removePublicScores :
      copy.removePreviouslySharedScores}
  </Button>
  return (
    <div className={styles.stack}>
      <p>{copy.removePublicScoresFor}</p>
      <div className={styles.actions}>
        <Button variant="native" size="unstyled" type="button" className={styles.danger} onClick={() => { setConfirm(undefined); void store.withdraw() }}>
          {copy.removeAllScores}
        </Button>
        <Button variant="native" size="unstyled" type="button" className={styles.secondary} onClick={() => setConfirm(undefined)}>{copy.cancel}</Button>
      </div>
    </div>
  )
}

function PublicScores({ scores, id, locale }: { scores: Scores; id: ArcadeTitleId; locale: string }) {
  const { store, state } = scores
  const copy = scoresCopy(locale)
  const [permission, setPermission] = useState<Scores["store"]>()
  const entry = state.boards[id]
  const high = state.personal[id]?.high
  const upload = state.uploads[id]
  const active = state.mode === "active" && !state.closed && state.online
  const loading = entry?.phase === "loading"
  const ready = entry?.phase === "ready"
  const needsPost = high && !state.personal[id]?.privateOnly && ready && high.score > (entry.board.me?.score ?? -1)
  useEffect(() => {
    if (!active) return
    let visible = true
    // A StrictMode preflight must not cause another network request.
    void Promise.resolve().then(() => { if (visible) void store.list(id) })
    return () => { visible = false }
  }, [store, active, id])

  return (
    <section className={styles.card}>
      <div className={styles.head}>
        <h3>{copy.community}</h3>
        {active && <Button variant="native" size="unstyled" type="button" className={styles.secondary} disabled={loading || upload === "sending"} onClick={() => void store.list(id)}>
          {copy.refresh}
        </Button>}
      </div>
      {!state.online && <div className={styles.stack}>
        <strong>{copy.onThisDeviceOnly}</strong>
        <p>{copy.theOnlineLeaderboardIs}</p>
      </div>}
      {state.online && !state.closed && state.mode === "private" && (
        <div className={styles.stack}>
          <p>{copy.yourScoreAndLevel}</p>
          <p>{copy.sharedScoresRemainVisible}</p>
          {state.saved && <>
            <label className={styles.check}>
              <Checkbox checked={permission === store} onChange={event => setPermission(event.target.checked ? store : undefined)} />
              <span>{copy.iAgreeToAutomatically}</span>
            </label>
            <Button variant="native" size="unstyled" type="button" className={styles.primary} disabled={permission !== store} onClick={() => {
              setPermission(undefined)
              store.join()
            }}>{copy.joinLeaderboard}</Button>
          </>}
        </div>
      )}
      {active && <>
        <p className={styles.note}>{copy.scoresAreReportedBy}</p>
        {(!entry || loading) && <p role="status">{copy.loadingScores}</p>}
        {entry?.phase === "error" && <p className={styles.warning} role="alert">
          {copy.scoresUnavailableCheckYour}
        </p>}
        {ready && <Board board={entry.board} locale={locale} />}
        {upload === "error" && <p className={styles.warning} role="alert">
          {copy.sharingFailedYourPersonal}
        </p>}
        {upload === "sent" && <p className={styles.success} role="status">
          {copy.recordSentRefreshTo}
        </p>}
        {state.personal[id]?.privateOnly && <p className={styles.note}>
          {copy.yourWithdrawnRecordStays}
        </p>}
        {needsPost && upload !== "sent" && <Button variant="native" size="unstyled" type="button" className={styles.primary} disabled={upload === "sending"}
          onClick={() => void store.submit(id)}>
          {upload === "sending" ? copy.sharing :
            copy.sharePersonalBest + " · " + new Intl.NumberFormat(locale).format(high.score)}
        </Button>}
      </>}
      <Withdrawal scores={scores} locale={locale} />
    </section>
  )
}

export function ArcadeScores({ scores, initialGame, names, locale, play, translate }: ArcadeScoresProps) {
  const t=translate??createArcadeTranslator(locale)
  const [id, setId] = useState<ArcadeTitleId>(initialGame)
  return (
    <div className={styles.root} lang={t.locale}>
      <div className={styles.choose}>
      <label className={styles.selector}>
        <span>{t("arcade.scores.game")}</span>
        <Choice label={t("arcade.scores.game")} value={id} onChange={setId} options={arcadeIds.map(game => ({ value: game, label: names[game] }))}/>
      </label>
      {play&&<Button variant="native" size="unstyled" type="button" data-testid="arcade-score-play" className={styles.playNow} onClick={()=>play(id)}>
        <svg viewBox="0 0 16 16" height="14" width="14" aria-hidden="true"><path fill="currentColor" d="M3 2.5q0-1.6 1.5-.7l9 5.2q1.6 1 0 2l-9 5.2Q3 15 3 13Z"/></svg>
        {t("arcade.play")}
      </Button>}
      </div>
      <div className={styles.columns}>
        <Records scores={scores} id={id} t={t} />
        {scores.state.online&&<PublicScores scores={scores} id={id} locale={locale} />}
      </div>
    </div>
  )
}
