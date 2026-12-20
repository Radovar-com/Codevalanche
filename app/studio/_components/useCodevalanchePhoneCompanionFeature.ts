"use client"

import { useEffect, useSyncExternalStore } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"

import {
  readCodevalancheFeatureFlagsSnapshot,
  type CodevalancheFeatureFlagState,
} from "@/lib/desktop/codevalancheFeatureFlags"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * The phone companion flag, as the Studio sees it.
 *
 * ONE STORE FOR THE WHOLE WINDOW. The sidebar button, Settings and the Setup
 * Guide all read this. The public build has no switch for it (APP-01, owner,
 * 19 Oct 2026): the flag is on only where the environment override
 * `CODEVALANCHE_FEATURE_PHONE_COMPANION=1` is set. Until the first read answers, the flag is
 * OFF: a phone button that flashes in and then disappears would be worse than
 * one that appears a moment late on the reference system.
 */

const CODEVALANCHE_FEATURE_FLAGS_PATH = codevalancheRoutePath("/api/codevalanche-desktop/feature-flags")

type PhoneCompanionStore = {
  state: CodevalancheFeatureFlagState | null
  loading: Promise<void> | null
  listeners: Set<() => void>
}

const store: PhoneCompanionStore = { state: null, loading: null, listeners: new Set() }

function publish(next: CodevalancheFeatureFlagState | null): void {
  store.state = next
  for (const listener of [...store.listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  store.listeners.add(listener)
  return () => {
    store.listeners.delete(listener)
  }
}

function readEnabled(): boolean {
  return store.state?.enabled === true
}

function readServerEnabled(): boolean {
  return false
}

/** Reads the flag once per window (again after `refresh`). Never throws. */
function loadCodevalanchePhoneCompanionFeature(options: { readonly refresh?: boolean } = {}): Promise<void> {
  if (typeof window === "undefined" || typeof fetch !== "function") return Promise.resolve()
  if (store.loading && !options.refresh) return store.loading
  if (store.state && !options.refresh) return Promise.resolve()
  store.loading = requestCodevalancheRoute(CODEVALANCHE_FEATURE_FLAGS_PATH, {
    cache: "no-store",
    timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
  })
    .then(async (response) => {
      const body = await response.json().catch(() => null) as unknown
      const snapshot = response.ok ? readCodevalancheFeatureFlagsSnapshot(body) : null
      if (snapshot) publish(snapshot.phoneCompanion)
    })
    .catch(() => undefined)
    .finally(() => {
      store.loading = null
    })
  return store.loading
}

/**
 * Whether the phone companion surfaces may render. False until the first read answers.
 * `read: false` (a surface with no phone UI, e.g. browser Settings) never fetches and answers false.
 */
export function useCodevalanchePhoneCompanionEnabled(options: { readonly read?: boolean } = {}): boolean {
  const read = options.read !== false
  const enabled = useSyncExternalStore(subscribe, readEnabled, readServerEnabled)
  useEffect(() => {
    if (read) void loadCodevalanchePhoneCompanionFeature()
  }, [read])
  return read && enabled
}

/** Test seam: set the flag without a network read. */
export function primeCodevalanchePhoneCompanionFeatureForTests(state: CodevalancheFeatureFlagState | null): void {
  publish(state)
}
