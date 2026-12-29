"use client"

import { useMemo, useSyncExternalStore } from "react"
import type { ArcadeLadder } from "../rank.ts"
import type { ArcadeStorage } from "../storage.ts"
import { createScoreStore } from "./store.ts"

export function useArcadeScores(profileKey: string, ladder?: ArcadeLadder, storage?: ArcadeStorage) {
  const store = useMemo(() => createScoreStore(profileKey, ladder, storage), [profileKey, ladder, storage])
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.serverSnapshot)
  return { record: store.record, best: store.best, store, state }
}
