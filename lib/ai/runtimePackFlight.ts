import path from "node:path"

/** One operation owner across module replacement and all mutation callers. */
const flightKey = Symbol.for("codevalanche.runtime-packs.flight.v1")
const flightOwner = globalThis as typeof globalThis & { [flightKey]?: Set<string> }
export const packFlights = flightOwner[flightKey] ??= new Set<string>()
export const packFlightId = (stateRoot: string, packId: string) => `${process.platform === "win32" ? path.resolve(/*turbopackIgnore: true*/ stateRoot).toLowerCase() : path.resolve(/*turbopackIgnore: true*/ stateRoot)}\0${packId}`
