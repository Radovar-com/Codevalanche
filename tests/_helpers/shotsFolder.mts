import { getEnvironment } from "../../lib/config/environment.ts"

/** Where a test leaves its screenshots; unset, it takes none. */
export const shotsFolder = getEnvironment().ASTRA_SHOTS
