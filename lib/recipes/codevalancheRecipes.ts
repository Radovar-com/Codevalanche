export type Recipe = {
  id: string
  name: string
  text: string
  command?: string
  model?: { id: string; label: string; harnessId: string }
  permission?: { harnessId: string; value: string }
}
export type RecipeStorage = Pick<Storage, "getItem" | "setItem">
const RECIPE_STORAGE_KEY = "codevalanche-recipes"
export const RECIPE_FILE_LIMIT = 1_048_576
export const RECIPE_LIMIT = 200
export class RecipeError extends Error {
  readonly reason:
    | "invalid"
    | "version"
    | "size"
    | "fields"
    | "storage"
    | "changed"
  constructor(reason: RecipeError["reason"]) {
    super(reason)
    this.reason = reason
  }
}
const invalid = (): never => {
  throw new RecipeError("invalid")
}
function record(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid()
  const object = value as Record<string, unknown>
  if (Object.keys(object).some((key) => !keys.includes(key))) return invalid()
  return object
}
function string(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0)
      return code < 32 && code !== 9 && code !== 10 && code !== 13
    })
  )
    return invalid()
  return value
}
function validateRecipe(value: unknown, version: number): Recipe {
  const item = record(value, [
    "id",
    "name",
    version === 1 ? "template" : "text",
    "model",
    "permission",
    "command",
  ])
  const result: Recipe = {
    id: string(item.id, 100),
    name: string(item.name, 100).trim(),
    text: string(item[version === 1 ? "template" : "text"], 20000),
  }
  if (item.command !== undefined) {
    const command = string(item.command, 220)
    if (!/^recipe-[\p{L}\p{M}\p{N}]+(?:-[\p{L}\p{M}\p{N}]+)*$/u.test(command))
      return invalid()
    result.command = command
  }
  if (item.model !== undefined) {
    const model = record(item.model, ["id", "label", "harnessId"])
    result.model = {
      id: string(model.id, 500),
      label: string(model.label, 200),
      harnessId: string(model.harnessId, 100),
    }
  }
  if (item.permission !== undefined) {
    const permission = record(item.permission, ["harnessId", "value"])
    result.permission = {
      harnessId: string(permission.harnessId, 100),
      value: string(permission.value, 500),
    }
    if (result.model && result.model.harnessId !== result.permission.harnessId)
      return invalid()
  }
  return result
}
/**
 * Text pasted from a terminal carries colour codes and other invisible control
 * characters a recipe file refuses. The editor saves what the person sees:
 * escape sequences go whole, other control characters go, tabs and line breaks stay.
 */
export function cleanRecipeText(value: string): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "")
    .replace(/\u001b[@-Z\\-_]/gu, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, "")
}
function readRecipeFile(text: string): { version: number; rows: unknown[] } {
  if (new TextEncoder().encode(text).length > RECIPE_FILE_LIMIT)
    throw new RecipeError("size")
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return invalid()
  }
  const doc = record(parsed, ["format", "version", "recipes"])
  if (doc.format !== "codevalanche-recipes") return invalid()
  if (doc.version !== 1 && doc.version !== 2) throw new RecipeError("version")
  if (!Array.isArray(doc.recipes) || doc.recipes.length > RECIPE_LIMIT)
    throw new RecipeError("size")
  return { version: doc.version, rows: doc.recipes }
}
export function parseRecipeFile(text: string): Recipe[] {
  const { version, rows } = readRecipeFile(text)
  const recipes = rows.map((item) => validateRecipe(item, version))
  if (new Set(recipes.map((item) => item.id)).size !== recipes.length)
    return invalid()
  const commands = recipes.flatMap((recipe) =>
    recipe.command ? [recipe.command] : [],
  )
  if (new Set(commands).size !== commands.length) return invalid()
  return recipes
}
export function exportRecipeFile(recipes: readonly Recipe[]): string {
  const text = JSON.stringify(
    { format: "codevalanche-recipes", version: 2, recipes },
    null,
    2,
  )
  parseRecipeFile(text)
  return text
}
/** Saved recipes this version reads, and the rows it does not: those stay stored, untouched. */
function readStoredRecipes(raw: string) {
  const { version, rows } = readRecipeFile(raw)
  const recipes: Recipe[] = []
  const unread: unknown[] = []
  for (const row of rows) {
    try {
      const recipe = validateRecipe(row, version)
      if (recipes.some((item) => item.id === recipe.id ||
          (recipe.command !== undefined && item.command === recipe.command))) invalid()
      recipes.push(recipe)
    } catch {
      unread.push(row)
    }
  }
  return { version, recipes, unread }
}
function unreadRows(storage: RecipeStorage): unknown[] {
  try {
    const raw = storage.getItem(RECIPE_STORAGE_KEY)
    return raw === null ? [] : readStoredRecipes(raw).unread
  } catch {
    return []
  }
}
export function saveRecipes(
  storage: RecipeStorage,
  recipes: readonly Recipe[],
): void {
  let text = exportRecipeFile(recipes)
  const unread = unreadRows(storage)
  if (unread.length) {
    text = JSON.stringify({ format: "codevalanche-recipes", version: 2, recipes: [...recipes, ...unread] }, null, 2)
    readRecipeFile(text)
  }
  try {
    storage.setItem(RECIPE_STORAGE_KEY, text)
  } catch {
    throw new RecipeError("storage")
  }
}
export function loadRecipes(
  storage: RecipeStorage,
  starters: readonly Recipe[],
): Recipe[] {
  let raw: string | null
  try {
    raw = storage.getItem(RECIPE_STORAGE_KEY)
  } catch {
    throw new RecipeError("storage")
  }
  if (raw === null) {
    saveRecipes(storage, starters)
    return [...starters]
  }
  const { version, recipes, unread } = readStoredRecipes(raw)
  if (unread.length && !recipes.length) return invalid()
  if (version === 1) saveRecipes(storage, recipes)
  return recipes
}

// Legacy storage has no recorded owner. Leave it intact until ownership is explicit.
export function recipeStorageKey(session: {
  tenantId: string
  userId: string
  accountTenantId?: string
  accountUserId?: string
} | null): string | null {
  if (!session?.tenantId.trim() || !session.userId.trim()) return null
  return RECIPE_STORAGE_KEY + ":" + JSON.stringify([
    session.tenantId, session.userId, session.accountTenantId ?? null, session.accountUserId ?? null,
  ])
}

export function importRecipes(
  current: readonly Recipe[],
  text: string,
  createId: () => string,
): Recipe[] {
  const imported = parseRecipeFile(text)
  const next = [
    ...current,
    ...imported.map((recipe) => ({
      ...recipe,
      id: createId(),
      command: undefined,
    })),
  ]
  parseRecipeFile(exportRecipeFile(next))
  return next
}
const FIELD = /\{([\p{L}_][\p{L}\p{N}_ -]{0,63})\}/gu
export function recipeFields(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(FIELD), (match) => match[1]!))]
}
export function fillRecipe(
  text: string,
  values: Readonly<Record<string, string>>,
): string {
  if (
    recipeFields(text).some(
      (field) => !Object.hasOwn(values, field) || !values[field]?.trim(),
    )
  )
    throw new RecipeError("fields")
  const result = text.replace(FIELD, (_match, field: string) => values[field]!)
  if (result.length > 100000) throw new RecipeError("size")
  return result
}
export function checkRecipePin(
  recipe: Recipe,
  context: {
    modelId: string
    harnessId: string
    permissionValue: string | null
    models: readonly { id: string; harnessId: string }[]
  },
): "model" | "permission" | null {
  if (
    recipe.model &&
    (recipe.model.id !== context.modelId ||
      recipe.model.harnessId !== context.harnessId ||
      !context.models.some(
        (model) =>
          model.id === recipe.model!.id &&
          model.harnessId === context.harnessId,
      ))
  )
    return "model"
  if (
    recipe.permission &&
    (recipe.permission.harnessId !== context.harnessId ||
      recipe.permission.value !== context.permissionValue)
  )
    return "permission"
  return null
}

/** Compare validated snapshots; a removed or edited recipe must be chosen again. */
export function isRecipeDraftCurrent(
  snapshot: Recipe,
  current: readonly Recipe[],
): boolean {
  const stored = current.find((recipe) => recipe.id === snapshot.id)
  return Boolean(
    stored && exportRecipeFile([stored]) === exportRecipeFile([snapshot]),
  )
}

/** Human-readable command names are allocated once, independent of list order. */
export function assignRecipeCommands(recipes: readonly Recipe[]): Recipe[] {
  const used = new Set(
    recipes.flatMap((recipe) => (recipe.command ? [recipe.command] : [])),
  )
  return recipes.map((recipe) => {
    if (recipe.command) return recipe
    const stem = recipeCommandStem(recipe.name)
    let command = stem
    for (let suffix = 2; used.has(command); suffix++)
      command = `${stem}-${suffix}`
    used.add(command)
    return { ...recipe, command }
  })
}

/**
 * Undo of a delete: the recipe goes back where it was. A recipe added in the
 * meantime keeps its place after it; a command another recipe took since is
 * given up, so the next assignment names this one afresh.
 */
export function restoreDeletedRecipe(
  current: readonly Recipe[],
  recipe: Recipe,
  index: number,
): Recipe[] {
  if (current.some((item) => item.id === recipe.id)) return [...current]
  const { command, ...unnamed } = recipe
  const restored: Recipe = command && current.some((item) => item.command === command) ? unnamed : recipe
  const at = Math.max(0, Math.min(index, current.length))
  return [...current.slice(0, at), restored, ...current.slice(at)]
}

export function replaceRecipe(
  current: readonly Recipe[],
  original: Recipe,
  edited: Recipe,
): Recipe[] {
  if (!isRecipeDraftCurrent(original, current)) throw new RecipeError("changed")
  return current.map((recipe) =>
    recipe.id === original.id
      ? { ...edited, id: original.id, command: original.command }
      : recipe,
  )
}

/**
 * Combining marks (Hindi vowel signs, the dot Turkish "İ" lowercases to) are
 * part of their word; splitting on them turned "परीक्षण" into "पर-क-षण".
 */
export function recipeCommandStem(name: string): string {
  const words = name
    .normalize("NFKC")
    .toLocaleLowerCase("en")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")
  const short = Array.from(words).slice(0, 80).join("").replace(/-$/u, "")
  return `recipe-${short || "saved"}`
}
