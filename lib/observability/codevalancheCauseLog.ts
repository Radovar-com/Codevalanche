/** Keeps the raw cause of a handled failure in the log; the person reads the localized sentence, or the work goes on. */
export function keepCodevalancheCauseInLog(what: string, error: unknown): void {
  // eslint-disable-next-line no-console -- the one place for a handled failure's raw cause
  console.warn(what, error)
}
