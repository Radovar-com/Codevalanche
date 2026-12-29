/**
 * The start specification contract, kept in its own module because the Studio
 * start surface imports it in the browser. `manifest.ts` reaches the Node-only
 * tenant context, so anything the client needs has to live outside it.
 *
 * A specification document supplied at project start is stored as ordinary
 * project source at this fixed path, so the agent reads it the same way it
 * reads every other file. ProjectIntake references the same path as `spec`
 * source evidence; there is no second document store.
 */
export const CODEVALANCHE_WORKSPACE_START_SPEC_PATH = "docs/codevalanche-start-spec.md"
