// Read the Help menu answer only. Issuance, expiry and redemption stay native.
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

function need(value, part) {
  if (!value) throw new Error("Desktop restart: " + part)
  return value
}

export function desktopRestartContract(read, bridge, commands) {
  const name = "sidecar_request_restart"
  const signature = commands.get(name)
  need(signature?.params.length === 1 && signature.params[0].join(":") === "confirmation:string | null", "argument")
  need(/^\s*restartSidecar:\s*\(confirmation\)\s*=>\s*invokeRaw\('sidecar_request_restart',\s*typeof confirmation === 'string' \? \{ confirmation \} : \{\}\),\s*$/mu.test(bridge), "adapter")

  const source = stripRustComments(read("desktop/src-tauri/src/commands/service_recovery.rs")).split("#[cfg(test)]")[0]
  const refusal = readRustConstant(source, "UNAUTHORIZED")
  const limit = readRustConstant(source, "MAX_CONFIRMATION_LEN")
  need(typeof refusal.value === "string" && refusal.value.length && limit.type === "usize" && limit.value >= 32, "constants")
  const arms = need(/fn manual_restart_outcome_name\(outcome: ManualRestartOutcome\) -> &'static str \{\s*match outcome \{([^{}]+)\s*\}\s*\}/u.exec(source), "outcome match")[1]
  const outcomes = {}
  for (const arm of arms.split(",").map(value => value.trim()).filter(Boolean)) {
    const [, key, value] = need(/^ManualRestartOutcome::(Accepted|AlreadyRunning|Stopped)\s*=>\s*"([a-z0-9-]+)"$/u.exec(arm), "outcome arm")
    need(!Object.hasOwn(outcomes, key) && !Object.values(outcomes).includes(value), "ambiguous outcome")
    outcomes[key] = value
  }
  need(Object.keys(outcomes).length === 3, "missing outcome")

  // Match every answer branch, including the two without a question. Any new
  // shape must be reviewed before a generated success can reach the menu.
  const body = (fn, result) => {
    const part = need(source.split("fn " + fn + "(")[1], fn).split("\n}")[0]
    need(part.includes(result), fn + " result")
    return part.slice(part.indexOf(result) + result.length).replace(/"[^"]*"|\s+/gu, token => token.trim() || " ").trim()
  }
  need(body(name, "-> Result<Value, ()> {") ===
    'if authorize_studio_caller(&window, &state).is_err() { return Ok(RestartAnswer::Refused.emit()); } ' +
    'Ok(answer_restart_request( confirmation .as_deref() .filter(|ticket| ticket.len() <= MAX_CONFIRMATION_LEN), ' +
    'healthy_restart_tickets(), Instant::now(), || crate::menu::restart_sidecar(window.app_handle()), ' +
    '|| sidecar_is_healthy(&state), || restart_healthy_sidecar(&state), ))', "command")
  need(/fn issue\(&self, now: Instant\) -> String \{\s*let ticket = uuid::Uuid::new_v4\(\)\.simple\(\)\.to_string\(\);\s*[^{};]+;\s*ticket\s*\}/u.test(source), "confirmation format")
  const plain = "RestartAnswer::Finished(outcome).emit()"
  const wire = need(source.split("impl RestartAnswer {")[1], "typed receipt").split("\n}")[0].replace(/\s+/gu, " ").trim()
  need(wire === 'fn emit(self) -> Value { match self { ' +
    'Self::Refused => json!({ "ok": false, "error": UNAUTHORIZED }), ' +
    'Self::Finished(outcome) => json!({ "ok": true, "outcome": manual_restart_outcome_name(outcome) }), ' +
    'Self::Confirm(confirmation) => json!({ "ok": true, "outcome": manual_restart_outcome_name(ManualRestartOutcome::AlreadyRunning), "confirmation": confirmation, }), } }', "wire")
  need(body("answer_restart_request", "-> Value {") ===
    'if confirmation.is_some_and(|ticket| tickets.redeem(ticket, now)) { ' +
    'let outcome = restart_while_healthy(); return ' + plain + '; } ' +
    'let outcome = recover(); if outcome == ManualRestartOutcome::AlreadyRunning && is_healthy() { ' +
    'return RestartAnswer::Confirm(tickets.issue(now)).emit(); } ' +
    plain, "answers")

  return {
    signatures: new Map([[name, { raw: true, optional: "confirmation", result: "DesktopRestartAnswer" }]]),
    lines: [
      "export const desktopRestartOutcomes = " + JSON.stringify(outcomes) + " as const",
      "const desktopRestartRefusal = " + JSON.stringify(refusal.value),
      ...reader,
    ],
  }
}

const reader = String.raw`type DesktopRestartAnswer =
  | { readonly ok: false; readonly error: typeof desktopRestartRefusal }
  | { readonly ok: true; readonly outcome: typeof desktopRestartOutcomes[keyof typeof desktopRestartOutcomes] }
  | { readonly ok: true; readonly outcome: typeof desktopRestartOutcomes.AlreadyRunning; readonly confirmation: string }

export function readDesktopRestartAnswer(raw: unknown): DesktopHostResult<"sidecar_request_restart"> | null {
  const refused = readExactSerializableRecordOrNull(raw, ["ok", "error"])
  if (refused?.ok === false && refused.error === desktopRestartRefusal) return { ok: false, error: desktopRestartRefusal }
  const plain = readExactSerializableRecordOrNull(raw, ["ok", "outcome"])
  if (plain?.ok === true) {
    for (const outcome of Object.values(desktopRestartOutcomes)) if (plain.outcome === outcome) return { ok: true, outcome }
  }
  const question = readExactSerializableRecordOrNull(raw, ["ok", "outcome", "confirmation"])
  if (question?.ok !== true || question.outcome !== desktopRestartOutcomes.AlreadyRunning ||
    typeof question.confirmation !== "string" || !/^[a-f0-9]{32}$/u.test(question.confirmation)) return null
  return { ok: true, outcome: desktopRestartOutcomes.AlreadyRunning, confirmation: question.confirmation }
}`.split("\n")
