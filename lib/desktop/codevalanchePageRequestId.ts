// One id per person's action on a page (a comment, a restore, a keep): the
// store replays a repeated request instead of doing it twice. Random bytes,
// not crypto.randomUUID, which a non-secure origin does not have.
export function newPageRequestId(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
}
