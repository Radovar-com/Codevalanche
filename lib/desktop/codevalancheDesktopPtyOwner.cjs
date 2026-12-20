/**
 * Codevalanche Desktop - who owns an interactive PTY session.
 *
 * A user looking at a running terminal must be able to answer one question
 * without guessing: *who started this?* Without an answer, a long-running or
 * runaway process is anonymous, and "should I kill it?" has no informed answer.
 *
 * The rule this module exists to enforce is that the answer is stamped by the
 * seam that actually created the session, never by the caller asking for one.
 * A self-declared owner is worth nothing: any renderer, and any agent, could
 * claim to be anything. So:
 *
 *   - `mintCodevalancheDesktopPtyUserOwner()` takes NO arguments at all. It is
 *     literally impossible for a request field to influence what it returns.
 *     That is the whole security argument for the user identity, and it is why
 *     it is a function rather than an exported constant a caller could clone
 *     and edit.
 *   - `mintCodevalancheDesktopPtyAgentOwner(record)` takes a record the *registry*
 *     produced, not a request. Every identity field is copied off that record.
 *     A caller supplies at most a lookup key; it never supplies a name.
 *
 * Renderer-safe: constants and pure functions, no Node builtins, so the Studio
 * can describe an owner with the same code the main process stamped it with.
 * CJS on purpose - the Electron main process (`.cjs`) and the typed renderer
 * both consume this exact file, so there is one implementation and no port to
 * drift.
 */

/**
 * The closed set of seams allowed to create a PTY session.
 *
 * A seam is not a label: it names the code path that did the creating. Adding
 * one means adding a door, which is a deliberate act with its own review.
 */
const CODEVALANCHE_DESKTOP_PTY_OWNER_SEAMS = Object.freeze({
  /** The Studio terminal UI, over the renderer IPC surface. Always the user. */
  userTerminalUi: 'user_terminal_ui',
  /** The main-process agent door, resolved against the agent-run registry. */
  agentRun: 'agent_run',
});

const CODEVALANCHE_DESKTOP_PTY_OWNER_KINDS = Object.freeze(['user', 'agent']);

/**
 * Which kind each seam is permitted to stamp. This is the pairing that makes a
 * half-forged owner (`kind: 'agent'` arriving from the UI seam) impossible to
 * validate rather than merely unlikely.
 */
const SEAM_KIND = Object.freeze({
  [CODEVALANCHE_DESKTOP_PTY_OWNER_SEAMS.userTerminalUi]: 'user',
  [CODEVALANCHE_DESKTOP_PTY_OWNER_SEAMS.agentRun]: 'agent',
});

/** Raised when a session would be created without a stamped owner. */
const CODEVALANCHE_PTY_OWNER_REQUIRED = 'codevalanche_pty_owner_required';
/** Raised when an owner did not come from a recognised seam. */
const CODEVALANCHE_PTY_OWNER_INVALID = 'codevalanche_pty_owner_invalid';
/** Raised when the agent door was asked for a run the registry does not have. */
const CODEVALANCHE_PTY_UNKNOWN_AGENT_RUN = 'codevalanche_pty_unknown_agent_run';
/** Raised when the agent door was installed without a registry to consult. */
const CODEVALANCHE_PTY_AGENT_RUNS_UNAVAILABLE = 'codevalanche_pty_agent_runs_unavailable';

/** Bound on any identity text that reaches a tab strip. */
const MAXIMUM_OWNER_LABEL_LENGTH = 48;
const MAXIMUM_RUN_ID_LENGTH = 64;

/**
 * Narrows registry-supplied text to something safe to render.
 *
 * Even a trusted registry must not be able to put escape sequences or newlines
 * into a terminal tab: this surface sits next to a real ANSI stream, and text
 * carrying its own control codes is how a label repaints a screen it does not
 * own. Refusal returns null rather than a scrubbed guess.
 */
/** C0 and C1 control ranges, written as escapes so the source stays plain ASCII. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/;

function narrowOwnerText(value, maximumLength) {
  if (typeof value !== 'string') return null;
  // No eslint-disable here: `no-control-regex` fires where the literal is
  // WRITTEN (line 76 carries the suppression), not where it is used. A directive
  // that suppresses nothing is worse than none — it teaches the next reader that
  // this line is dangerous when the dangerous line is elsewhere.
  if (CONTROL_CHARACTERS.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maximumLength) return null;
  return trimmed;
}

function freezeOwner(owner) {
  return Object.freeze(owner);
}

/**
 * The identity of a session the user started themselves.
 *
 * Takes no input by construction. This is the enforcement, not a convention:
 * there is no parameter for a caller to poison, so no request body, no IPC
 * payload and no renderer can change what a user-owned session reports.
 */
function mintCodevalancheDesktopPtyUserOwner() {
  return freezeOwner({
    kind: 'user',
    seam: CODEVALANCHE_DESKTOP_PTY_OWNER_SEAMS.userTerminalUi,
    agentId: null,
    agentLabel: null,
    agentRunId: null,
  });
}

/**
 * The identity of a session an agent run started.
 *
 * `record` must be what an agent-run registry returned, never what a caller
 * sent. The caller's only influence is the lookup key, and a key the registry
 * does not know produces a refusal - not an anonymous session, and not a
 * session labelled with whatever the caller wished for.
 *
 * A record for a run that is no longer active is refused too: a terminal
 * attributed to a finished run is a lie about who is responsible for it.
 */
function mintCodevalancheDesktopPtyAgentOwner(record) {
  if (!record || typeof record !== 'object') {
    const error = new Error(CODEVALANCHE_PTY_UNKNOWN_AGENT_RUN);
    error.code = CODEVALANCHE_PTY_UNKNOWN_AGENT_RUN;
    throw error;
  }
  const agentRunId = narrowOwnerText(record.runId, MAXIMUM_RUN_ID_LENGTH);
  const agentId = narrowOwnerText(record.agentId, MAXIMUM_OWNER_LABEL_LENGTH);
  // An ABSENT display label falls back to the agent id - that is a record that
  // simply did not carry one. A label that is PRESENT and unusable is a
  // refusal: silently substituting a different name for the one the registry
  // gave would be a scrub, and a scrubbed name is a name nobody chose being
  // shown as though someone had.
  const hasLabel = record.agentLabel !== undefined && record.agentLabel !== null;
  const agentLabel = hasLabel
    ? narrowOwnerText(record.agentLabel, MAXIMUM_OWNER_LABEL_LENGTH)
    : agentId;
  if (!agentRunId || !agentId || !agentLabel || record.active !== true) {
    const error = new Error(CODEVALANCHE_PTY_UNKNOWN_AGENT_RUN);
    error.code = CODEVALANCHE_PTY_UNKNOWN_AGENT_RUN;
    throw error;
  }
  return freezeOwner({
    kind: 'agent',
    seam: CODEVALANCHE_DESKTOP_PTY_OWNER_SEAMS.agentRun,
    agentId,
    agentLabel,
    agentRunId,
  });
}

/**
 * Structural check for an owner stamp.
 *
 * The seam and the kind must agree. That pairing is what makes a partially
 * forged stamp - an `agent` kind carrying the UI seam, or an agent stamp with
 * no run behind it - fail validation instead of quietly rendering as an agent.
 */
function isCodevalancheDesktopPtyOwner(value) {
  if (!value || typeof value !== 'object') return false;
  const expectedKind = SEAM_KIND[value.seam];
  if (!expectedKind || value.kind !== expectedKind) return false;
  if (value.kind === 'user') {
    return value.agentId === null && value.agentLabel === null && value.agentRunId === null;
  }
  return typeof value.agentId === 'string' && value.agentId !== ''
    && typeof value.agentLabel === 'string' && value.agentLabel !== ''
    && typeof value.agentRunId === 'string' && value.agentRunId !== '';
}

/**
 * The gate every session-creating path must pass.
 *
 * Fails closed and *before* the spawn: a session with no verifiable owner is
 * refused outright rather than started as "unknown". An anonymous terminal is
 * exactly the state this whole module exists to prevent.
 */
function assertCodevalancheDesktopPtyOwner(value) {
  if (value === undefined || value === null) {
    const error = new Error(CODEVALANCHE_PTY_OWNER_REQUIRED);
    error.code = CODEVALANCHE_PTY_OWNER_REQUIRED;
    throw error;
  }
  if (!isCodevalancheDesktopPtyOwner(value)) {
    const error = new Error(CODEVALANCHE_PTY_OWNER_INVALID);
    error.code = CODEVALANCHE_PTY_OWNER_INVALID;
    throw error;
  }
  return value;
}

/**
 * What the user reads on the tab.
 *
 * An owner that does not validate is described as unknown rather than as a
 * user: the honest answer to "who started this?" is never a reassuring guess.
 */
function describeCodevalancheDesktopPtyOwner(owner) {
  if (!isCodevalancheDesktopPtyOwner(owner)) return 'Unknown owner';
  if (owner.kind === 'user') return 'You';
  return `Agent · ${owner.agentLabel}`;
}

/** The long form, for a tooltip or a details row. */
function detailCodevalancheDesktopPtyOwner(owner) {
  if (!isCodevalancheDesktopPtyOwner(owner)) {
    return 'Codevalanche cannot attribute this terminal session to a user or an agent run.';
  }
  if (owner.kind === 'user') return 'Started by you, from the Codevalanche terminal.';
  return `Started by agent ${owner.agentLabel} (${owner.agentId}), run ${owner.agentRunId}.`;
}

module.exports = {
  mintCodevalancheDesktopPtyUserOwner,
  mintCodevalancheDesktopPtyAgentOwner,
  isCodevalancheDesktopPtyOwner,
  assertCodevalancheDesktopPtyOwner,
  describeCodevalancheDesktopPtyOwner,
  detailCodevalancheDesktopPtyOwner,
  CODEVALANCHE_DESKTOP_PTY_OWNER_SEAMS,
  CODEVALANCHE_DESKTOP_PTY_OWNER_KINDS,
  CODEVALANCHE_PTY_OWNER_REQUIRED,
  CODEVALANCHE_PTY_OWNER_INVALID,
  CODEVALANCHE_PTY_UNKNOWN_AGENT_RUN,
  CODEVALANCHE_PTY_AGENT_RUNS_UNAVAILABLE,
};
