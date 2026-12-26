"use client"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { getCodevalancheSessionSnapshot } from "@/lib/codevalanche/session/codevalancheSessionStore.ts"
import { useCallback, useEffect, useState } from "react"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import {
  assignRecipeCommands,
  exportRecipeFile,
  loadRecipes,
  saveRecipes,
  RecipeError,
  recipeStorageKey,
  type RecipeStorage,
  type Recipe,
} from "@/lib/recipes/codevalancheRecipes"

const CHANGED = "codevalanche-recipes-changed"
const STARTERS = [1, 2, 3, 4, 5, 6] as const
function createStarterRecipes(): Recipe[] {
  return STARTERS.map((index) => ({
    id: `starter-${index}`,
    name: t(`studio.recipes.starter${index}.name`),
    text: t(`studio.recipes.starter${index}.text`, {
      file: "{file}",
      branch: "{branch}",
      description: "{description}",
    }),
  }))
}
export function recipeErrorText(error: unknown): string {
  return t(
    `studio.recipes.${error instanceof RecipeError ? error.reason : "storage"}`,
  )
}
function currentStorage(key: string | null, generation: number): RecipeStorage {
  const identity = getCodevalancheSessionSnapshot()
  if (!key || !identity.authorized || generation !== identity.sessionGeneration ||
      key !== recipeStorageKey(identity.session)) throw new RecipeError("changed")
  return {
    getItem: () => window.localStorage.getItem(key),
    setItem: (_, value) => window.localStorage.setItem(key, value),
  }
}


export function useCodevalancheRecipes() {
  const { translator, loaded } = useCodevalancheLocalization()
  const { session, authorized, sessionGeneration } = useCodevalancheSession()
  const key = authorized ? recipeStorageKey(session) : null
  const scope = key ? JSON.stringify([key, sessionGeneration]) : null
  const [snapshot, setSnapshot] = useState<{
    scope: string | null
    recipes: Recipe[]
    ready: boolean
    error: string
  } | null>(null)
  const read = useCallback(() => {
    if (!key) return
    try {
      const storage = currentStorage(key, sessionGeneration)
      if (!loaded && window.localStorage.getItem(key) === null) {
        setSnapshot(null)
        return
      }
      const stored = loadRecipes(storage, createStarterRecipes())
      const stable = assignRecipeCommands(stored)
      if (exportRecipeFile(stable) !== exportRecipeFile(stored))
        saveRecipes(storage, stable)
      setSnapshot({ scope, recipes: stable, error: "", ready: true })
    } catch (e) {
      setSnapshot({ scope, recipes: [], error: recipeErrorText(e), ready: false })
    }
  }, [key, scope, sessionGeneration, loaded])
  useEffect(() => {
    if (!key) return
    read()
    const onStorage = (event: StorageEvent) => {
      if (event.key === key || event.key === null) read()
    }
    window.addEventListener(CHANGED, read)
    window.addEventListener("storage", onStorage)
    return () => {
      window.removeEventListener(CHANGED, read)
      window.removeEventListener("storage", onStorage)
    }
  }, [key, read, translator.locale])
  function readCurrent() {
    return loadRecipes(currentStorage(key, sessionGeneration), createStarterRecipes())
  }
  /**
   * A failed change is told to whoever made it (`onError`): the editor that
   * saved, the row that was deleted. Without one it becomes the shared error,
   * which every recipe surface shows until the next successful read.
   */
  function update(
    change: (current: Recipe[]) => Recipe[],
    onError?: (text: string) => void,
  ): boolean {
    try {
      const next = assignRecipeCommands(change(readCurrent()))
      saveRecipes(currentStorage(key, sessionGeneration), next)
      window.dispatchEvent(new Event(CHANGED))
      return true
    } catch (e) {
      if (onError) onError(recipeErrorText(e))
      else setSnapshot(previous => previous?.scope === scope
        ? { ...previous, error: recipeErrorText(e) } : previous)
      return false
    }
  }
  const current = scope && snapshot?.scope === scope ? snapshot : null
  return {
    scope, readCurrent, update, recipes: current?.recipes ?? [],
    error: current?.error ?? "", ready: current?.ready ?? false,
  }
}
