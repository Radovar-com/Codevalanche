import { createRunStreamSeats } from "./codevalancheRunStreamSeatPlan.ts"

/** The page's one set: every stream of this window shares the same six connections. */
export const codevalancheRunStreamSeats = createRunStreamSeats()
