// Every failure inside Arcade carries a code. What a person reads is chosen by the screen, in their language.
type ArcadeFault =
  | "bad_level" | "bad_day" | "bad_replay" | "save_size" | "save_shape" | "save_settings" | "save_round" | "save_locked"
  | "save_unavailable" | "save_changed" | "save_version" | "daily_unfinished" | "daily_size" | "daily_version"
  | "daily_no_win" | "daily_changed" | "daily_round" | "daily_inactive" | "copy_missing" | "copy_incomplete"
  | "copy_mismatch" | "copy_not_loaded" | "no_open_cell" | "pack_url" | "pack_http" | "pack_mime" | "pack_size"
  | "pack_catalog" | "pack_integrity" | "pack_aborted" | "scores_size" | "scores_shape" | "scores_record"

/** `detail` is for whoever reads a log: a language, a status or a key. It is never shown on screen. */
export class ArcadeError extends Error {
  readonly code: ArcadeFault
  readonly detail?: string
  constructor(code: ArcadeFault, detail?: string | number) {
    super(detail === undefined ? code : code + ":" + detail)
    this.name = "ArcadeError"
    this.code = code
    this.detail = detail === undefined ? undefined : String(detail)
  }
}
