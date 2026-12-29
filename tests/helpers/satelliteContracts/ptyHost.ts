/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
/** `codevalanche_pty_protocol::PTY_PROTOCOL_VERSION`: the host refuses any other. */
export const PTY_PROTOCOL_VERSION = 3

export function readCodevalancheDesktopRustPtyHostFrame(line: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new Error("pty_host_frame_invalid")
  }
  if (
    parsed === null
    || typeof parsed !== "object"
    || Array.isArray(parsed)
    || typeof (parsed as Record<string, unknown>).type !== "string"
    || ((parsed as Record<string, unknown>).type as string).trim().length === 0
  ) {
    throw new Error("pty_host_frame_invalid")
  }
  return parsed as Record<string, unknown>
}
