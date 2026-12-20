'use strict';

/**
 * WHAT COUNTS AS "an active task" for the power request, and how that answer
 * stops being true.
 *
 * Electron main cannot see a Studio run: runs live in the renderer and in the
 * sidecar. So the renderer PUBLISHES what it is doing and main keeps the answer.
 * That arrangement has one classic failure — the publisher dies and its last
 * message ("2 tasks running") is believed forever, so the machine never sleeps
 * again until reboot.
 *
 * Three mechanisms make that impossible here, and none of them is a promise:
 *   1. A claim is a LEASE with an expiry. A publisher that goes quiet expires on
 *      its own; nothing has to notice it died.
 *   2. A renderer's claims are dropped by owner id the moment its process is
 *      gone, so the common case is immediate rather than merely bounded.
 *   3. The OS-level request is owned by the native host PROCESS, so even a bug
 *      in this file cannot outlive the app (see codevalanche-windows-power).
 *
 * WHAT DOES NOT COUNT. An idle window, an open terminal with no running command,
 * a paused run, or a queued message. Keeping a PC awake because an app is merely
 * OPEN is exactly the behaviour users rightly resent.
 *
 * CommonJS because Electron main is the consumer;
 * `codevalancheDesktopPowerActivity.ts` is the typed view over this one
 * implementation.
 */

/** How long a published claim is believed without a refresh. */
const CODEVALANCHE_DESKTOP_POWER_LEASE_TTL_MS = 90_000;

/** How often a publisher should refresh, comfortably inside the TTL. */
const CODEVALANCHE_DESKTOP_POWER_LEASE_HEARTBEAT_MS = 25_000;

/**
 * The kinds of work that qualify. Closed on purpose: adding a kind is a
 * deliberate decision about somebody's battery, not an incidental import.
 */
const CODEVALANCHE_DESKTOP_POWER_QUALIFYING_KINDS = Object.freeze([
  'agent_run',
  'automation_run',
]);

/** A single publisher cannot inflate the count into something that looks stuck. */
const MAX_CLAIMS_PER_OWNER = 256;

function isCodevalancheDesktopPowerQualifyingKind(value) {
  return typeof value === 'string'
    && CODEVALANCHE_DESKTOP_POWER_QUALIFYING_KINDS.includes(value);
}

function createCodevalancheDesktopPowerActivityRegistry(input = {}) {
  const leaseTtlMs = Number.isFinite(input.leaseTtlMs) && input.leaseTtlMs > 0
    ? input.leaseTtlMs
    : CODEVALANCHE_DESKTOP_POWER_LEASE_TTL_MS;
  const byOwner = new Map();

  function project(nowMs) {
    for (const [ownerId, claims] of byOwner) {
      const live = claims.filter((claim) => nowMs - claim.claimedAtMs < leaseTtlMs);
      if (live.length === 0) byOwner.delete(ownerId);
      else if (live.length !== claims.length) byOwner.set(ownerId, live);
    }
    return describe();
  }

  function describe() {
    const claims = [...byOwner.values()].flat();
    return {
      activeTaskCount: claims.length,
      kinds: [...new Set(claims.map((claim) => claim.kind))].sort(),
      owners: [...byOwner.keys()].sort(),
    };
  }

  function describeForRestartAuthority() {
    const snapshot = describe();
    const claims = [...byOwner.values()]
      .flat()
      .map((claim) => ({ ownerId: claim.ownerId, kind: claim.kind, workId: claim.workId }))
      .sort((left, right) =>
        left.ownerId.localeCompare(right.ownerId)
        || left.kind.localeCompare(right.kind)
        || left.workId.localeCompare(right.workId));
    return { ...snapshot, claims };
  }

  return {
    publish(request = {}) {
      const nowMs = Number.isFinite(request.nowMs) ? request.nowMs : Date.now();
      const ownerId = typeof request.ownerId === 'string' ? request.ownerId.trim() : '';
      if (!ownerId) return project(nowMs);
      const seen = new Set();
      const claims = [];
      for (const candidate of Array.isArray(request.claims) ? request.claims : []) {
        // An unknown kind is DROPPED, never coerced to a known one: a renderer
        // must not be able to invent a reason to keep the machine awake.
        if (!isCodevalancheDesktopPowerQualifyingKind(candidate && candidate.kind)) continue;
        const workId = typeof candidate.workId === 'string' ? candidate.workId.trim() : '';
        if (!workId || seen.has(workId)) continue;
        seen.add(workId);
        claims.push({ ownerId, kind: candidate.kind, workId, claimedAtMs: nowMs });
        if (claims.length >= MAX_CLAIMS_PER_OWNER) break;
      }
      if (claims.length === 0) byOwner.delete(ownerId);
      else byOwner.set(ownerId, claims);
      return project(nowMs);
    },
    dropOwner(ownerId) {
      byOwner.delete(typeof ownerId === 'string' ? ownerId.trim() : '');
      return describe();
    },
    snapshot(nowMs) {
      return project(Number.isFinite(nowMs) ? nowMs : Date.now());
    },
    authoritySnapshot(nowMs) {
      project(Number.isFinite(nowMs) ? nowMs : Date.now());
      return describeForRestartAuthority();
    },
  };
}

/**
 * The single place that decides whether the request is held.
 *
 * All three conditions are required, and the ORDER of the refusals is
 * deliberate: the setting is checked first, so a user who turned it off is never
 * told the reason was something else.
 */
function decideCodevalancheDesktopPowerHold(input = {}) {
  const activeTaskCount = Number.isInteger(input.activeTaskCount) && input.activeTaskCount > 0
    ? input.activeTaskCount
    : 0;
  if (input.keepAwakeDuringActiveTasks !== true) {
    return { shouldHold: false, activeTaskCount, reason: 'setting_off' };
  }
  if (activeTaskCount === 0) {
    return { shouldHold: false, activeTaskCount, reason: 'no_qualifying_work' };
  }
  if (input.authorityAvailable !== true) {
    return { shouldHold: false, activeTaskCount, reason: 'authority_unavailable' };
  }
  return { shouldHold: true, activeTaskCount, reason: 'holding' };
}

module.exports = {
  CODEVALANCHE_DESKTOP_POWER_LEASE_HEARTBEAT_MS,
  CODEVALANCHE_DESKTOP_POWER_LEASE_TTL_MS,
  CODEVALANCHE_DESKTOP_POWER_QUALIFYING_KINDS,
  createCodevalancheDesktopPowerActivityRegistry,
  decideCodevalancheDesktopPowerHold,
  isCodevalancheDesktopPowerQualifyingKind,
};
