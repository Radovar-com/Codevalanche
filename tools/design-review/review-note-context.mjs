// M-FE W02: a review note keeps the conditions its frame actually rendered
// when the note was made, and keeps its own candidate as provenance after the
// candidate changes. review.js mirrors the browser half of this contract
// (it is served alone); this module is the store's authority and the shared
// reading of stored notes.

export const REVIEW_NOTE_CONTEXT_VERSION = 1;
export const REVIEW_NOTE_WIDTHS = Object.freeze([360, 640, 900, 1200]);
const THEMES = ['light', 'dark'];
const MOTION_PREFERENCES = ['system', 'reduced'];
const DIRECTIONS = ['ltr', 'rtl'];
const PHASES = ['selection', 'create'];
const VERSIONS = ['before', 'after'];
const CONTEXT_KEYS = ['v', 'capturedAt', 'phase', 'frame', 'candidateId', 'scenario', 'viewport', 'observedWidth', 'theme', 'motion', 'direction'];
const MOTION_KEYS = ['preference', 'systemReduced', 'effective'];

export class ReviewNoteContextError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReviewNoteContextError';
    this.code = code;
  }
}

const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const fail = (detail) => { throw new ReviewNoteContextError('review_note_context_malformed', `Condițiile observației sunt invalide (${detail}).`); };

/**
 * The finite, exact shape of observed note conditions. Throws on anything
 * else; never fills a missing field from the viewer's current settings.
 * `noteCandidateId`/`noteVersion`, when given, bind the conditions to the
 * candidate and frame the note itself names.
 */
export function validateReviewNoteContext(value, {noteCandidateId, noteVersion} = {}) {
  if (!plainObject(value) || !exactKeys(value, CONTEXT_KEYS)) fail('formă');
  if (value.v !== REVIEW_NOTE_CONTEXT_VERSION) fail('versiune');
  if (typeof value.capturedAt !== 'string' || value.capturedAt.length > 40 || Number.isNaN(Date.parse(value.capturedAt))) fail('moment');
  if (!PHASES.includes(value.phase)) fail('fază');
  if (!VERSIONS.includes(value.frame)) fail('vedere');
  if (typeof value.candidateId !== 'string' || !value.candidateId || value.candidateId.length > 200) fail('candidat');
  if (typeof value.scenario !== 'string' || !value.scenario || value.scenario.length > 50) fail('scenariu');
  if (!REVIEW_NOTE_WIDTHS.includes(value.viewport)) fail('lățime');
  if (value.observedWidth !== null && (!Number.isInteger(value.observedWidth) || value.observedWidth < 0 || value.observedWidth > 10000)) fail('lățime observată');
  if (!THEMES.includes(value.theme)) fail('temă');
  const motion = value.motion;
  if (!plainObject(motion) || !exactKeys(motion, MOTION_KEYS)) fail('mișcare');
  if (!MOTION_PREFERENCES.includes(motion.preference) || typeof motion.systemReduced !== 'boolean') fail('mișcare');
  const effective = motion.preference === 'reduced' || motion.systemReduced ? 'reduced' : 'full';
  if (motion.effective !== effective) fail('mișcare efectivă');
  if (!DIRECTIONS.includes(value.direction)) fail('direcție');
  if (noteCandidateId !== undefined && value.candidateId !== noteCandidateId) {
    throw new ReviewNoteContextError('review_note_context_candidate_mismatch', 'Vederea observată arăta alt candidat decât cel evaluat. Reîncarcă vederile.');
  }
  if (noteVersion !== undefined && value.frame !== noteVersion) fail('vedere diferită de notă');
  return {
    v: value.v, capturedAt: value.capturedAt, phase: value.phase, frame: value.frame, candidateId: value.candidateId,
    scenario: value.scenario, viewport: value.viewport, observedWidth: value.observedWidth, theme: value.theme,
    motion: {preference: motion.preference, systemReduced: motion.systemReduced, effective: motion.effective},
    direction: value.direction,
  };
}

/** known | unknown (legacy note without conditions) | malformed (present but not readable). */
export function describeReviewNoteContext(note) {
  if (!plainObject(note) || !Object.hasOwn(note, 'context') || note.context === undefined || note.context === null) {
    return {status: 'unknown', context: null};
  }
  try {
    return {status: 'known', context: validateReviewNoteContext(note.context)};
  } catch (error) {
    return {status: 'malformed', context: null, reason: error.message};
  }
}

/**
 * A stored note read against the candidate presented now. The stored record is
 * never rewritten: id, createdAt and candidateId stay the note's own.
 */
export function projectReviewNote(note, currentCandidateId) {
  const described = describeReviewNoteContext(note);
  const candidateId = typeof note?.candidateId === 'string' ? note.candidateId : null;
  return {
    ...note,
    provenance: {candidateId, historical: candidateId !== currentCandidateId},
    contextStatus: described.status,
    context: described.context,
  };
}

export function projectReviewNotes(notes, currentCandidateId) {
  return (Array.isArray(notes) ? notes : []).map((note) => projectReviewNote(note, currentCandidateId));
}

/**
 * What can be put back on screen for a note, and why the restore is partial.
 * Direction is owned by the scenario, so restoring the scenario restores it.
 */
export function reviewNoteRestorePlan(note, {currentCandidateId, systemReduced}) {
  const projected = projectReviewNote(note, currentCandidateId);
  const apply = {scenario: note?.scenario, version: note?.version};
  const partial = [];
  if (projected.provenance.historical) partial.push('candidate_artifact_missing');
  if (projected.contextStatus !== 'known') partial.push(projected.contextStatus === 'malformed' ? 'conditions_malformed' : 'conditions_unknown');
  else {
    const context = projected.context;
    Object.assign(apply, {scenario: context.scenario, version: context.frame, viewport: context.viewport, theme: context.theme, motion: context.motion.preference});
    if (context.motion.effective === 'full' && systemReduced) partial.push('system_reduced_motion');
  }
  return {apply, partial};
}
