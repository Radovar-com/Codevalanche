const GENERIC = "Robotul nu a confirmat rezultatul așteptat; pasul care s-a oprit este indicat în trace și în raport."
const OBSERVED = {
  failed: "Aplicația a raportat tura ca eșuată. Era așteptată o tură încheiată cu succes.",
  interrupted: "Aplicația a raportat tura ca întreruptă. Era așteptată o tură încheiată cu succes.",
  cancelled: "Tura a fost oprită înainte de confirmarea finalizării cu succes.",
} as const
type Outcome = keyof typeof OBSERVED
const outcomes = new WeakMap<object, Outcome>()

/** Only a canonical terminal status is retained. No technical cause, payload or credential is accepted. */
export class JourneyOutcomeFailure extends Error {
  constructor(status: Outcome) {
    super(OBSERVED[status])
    this.name = "JourneyOutcomeFailure"
    outcomes.set(this, status)
  }
}

/** Only errors minted here get a specific observation; never read message/cause/stack from a raw error. */
export function journeyFailureObservation(cause: unknown): string {
  const status = cause && typeof cause === "object" ? outcomes.get(cause) : undefined
  return status === undefined ? GENERIC : OBSERVED[status]
}
