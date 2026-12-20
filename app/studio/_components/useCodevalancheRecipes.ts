"use client"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { useCallback, useEffect, useState } from "react"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import {
  assignRecipeCommands,
  exportRecipeFile,
  loadRecipes,
  saveRecipes,
  RecipeError,
  RECIPE_STORAGE_KEY,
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
export function useCodevalancheRecipes() {
  const { translator, loaded } = useCodevalancheLocalization()
  const [recipes, setRecipes] = useState<Recipe[]>([])
  const [error, setError] = useState("")
  const [ready, setReady] = useState(false)
  const read = useCallback(() => {
    try {
      if (!loaded && window.localStorage.getItem(RECIPE_STORAGE_KEY) === null) {
        setReady(false)
        return
      }
      const stored = loadRecipes(window.localStorage, createStarterRecipes())
      const stable = assignRecipeCommands(stored)
      if (exportRecipeFile(stable) !== exportRecipeFile(stored))
        saveRecipes(window.localStorage, stable)
      setRecipes(stable)
      setError("")
      setReady(true)
    } catch (e) {
      setError(recipeErrorText(e))
      setReady(false)
    }
  }, [loaded])
  useEffect(() => {
    read()
    const onStorage = (event: StorageEvent) => {
      if (event.key === RECIPE_STORAGE_KEY || event.key === null) read()
    }
    window.addEventListener(CHANGED, read)
    window.addEventListener("storage", onStorage)
    return () => {
      window.removeEventListener(CHANGED, read)
      window.removeEventListener("storage", onStorage)
    }
  }, [read, translator.locale])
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
      const next = assignRecipeCommands(
        change(loadRecipes(window.localStorage, createStarterRecipes())),
      )
      saveRecipes(window.localStorage, next)
      window.dispatchEvent(new Event(CHANGED))
      return true
    } catch (e) {
      if (onError) onError(recipeErrorText(e))
      else setError(recipeErrorText(e))
      return false
    }
  }
  return { recipes, error, ready, update }
}
