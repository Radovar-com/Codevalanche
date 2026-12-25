"use client"
import {
  createContext,
  useContext,
  useId,
  useState,
  useMemo,
  type ReactNode,
} from "react"
import { Plus } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { showUndoToast } from "@/components/ui/toast"
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog"
import {
  translateCodevalancheStudio as t,
  useCodevalancheStudioLocalization,
} from "@/lib/localization/codevalancheStudioLocalization"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import {
  cleanRecipeText,
  replaceRecipe,
  fillRecipe,
  recipeFields,
  importRecipes,
  restoreDeletedRecipe,
  exportRecipeFile,
  RecipeError,
  RECIPE_FILE_LIMIT,
  RECIPE_LIMIT,
  type Recipe,
} from "@/lib/recipes/codevalancheRecipes"
import {
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_CARD_CLASS,
} from "@/lib/ui/settings-layout-styles"
import {
  useCodevalancheRecipes,
  recipeErrorText,
} from "./useCodevalancheRecipes"

type PinContext = {
  model?: Recipe["model"]
  permission?: Recipe["permission"]
}
const PinContext = createContext<PinContext>({})
export function CodevalancheRecipePinProvider(
  input: PinContext & { children: ReactNode },
) {
  const modelId = input.model?.id
  const modelLabel = input.model?.label
  const modelHarnessId = input.model?.harnessId
  const model = useMemo(() => modelId === undefined || modelLabel === undefined || modelHarnessId === undefined
    ? undefined : { id: modelId, label: modelLabel, harnessId: modelHarnessId }, [modelId, modelLabel, modelHarnessId])
  const permissionHarnessId = input.permission?.harnessId
  const permissionValue = input.permission?.value
  const permission = useMemo(() => permissionHarnessId === undefined || permissionValue === undefined
    ? undefined : { harnessId: permissionHarnessId, value: permissionValue }, [permissionHarnessId, permissionValue])
  const value = useMemo(() => ({ model, permission }), [model, permission])
  return (
    <PinContext.Provider value={value}>{input.children}</PinContext.Provider>
  )
}
function ErrorNotice({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="text-sm text-[var(--cv-danger)]">
      {text}
    </p>
  ) : null
}

export function CodevalancheRecipeEditor({
  recipe,
  onClose,
  onSave,
  saveError,
  title,
}: {
  recipe: Recipe
  onClose: () => void
  saveError?: string
  /** Settings and the "/" menu open an empty editor; a chat message opens it as "Save as recipe". */
  title?: string
  /** `fail` receives why this save was refused; it is shown in this editor only. */
  onSave: (recipe: Recipe, fail: (text: string) => void) => boolean
}) {
  useCodevalancheStudioLocalization()
  const pins = useContext(PinContext)
  const modelCandidate = pins.model ?? recipe.model
  const permissionCandidate = pins.permission ?? recipe.permission
  const id = useId()
  const [name, setName] = useState(recipe.name)
  const [text, setText] = useState(recipe.text)
  const [model, setModel] = useState(recipe.model)
  const [permission, setPermission] = useState(recipe.permission)
  const [error, setError] = useState("")
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        closeLabel={t("studio.core.close")}
        className="max-h-[85dvh] overflow-y-auto"
      >
        <DialogTitle>{title ?? t("studio.recipes.saveMessage")}</DialogTitle>
        <DialogDescription>{t("studio.recipes.help")}</DialogDescription>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            const cleanName = cleanRecipeText(name).trim()
            const cleanText = cleanRecipeText(text)
            if (!cleanName || !cleanText.trim()) {
              setError(t("studio.recipes.fields"))
              return
            }
            if (cleanText.length > 20000) {
              setError(t("studio.recipes.size"))
              return
            }
            let failure = ""
            if (
              onSave(
                {
                  ...recipe,
                  name: cleanName,
                  text: cleanText,
                  ...(model ? { model } : { model: undefined }),
                  ...(permission ? { permission } : { permission: undefined }),
                },
                (reason) => {
                  failure = reason
                },
              )
            )
              onClose()
            else setError(failure || t("studio.recipes.storage"))
          }}
        >
          <label className="block" htmlFor={`${id}-name`}>
            {t("studio.recipes.name")}
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={100}
              required
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="block" htmlFor={`${id}-text`}>
            {t("studio.recipes.text")}
            <Textarea
              id={`${id}-text`}
              value={text}
              maxLength={20000}
              required
              rows={7}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          {modelCandidate ? (
            <label className="flex items-center justify-between gap-3">
              {t("studio.recipes.pinModel")}
              {model?.label ? (
                <span className="truncate text-sm">{model.label}</span>
              ) : null}
              <Switch
                aria-label={t("studio.recipes.pinModel")}
                checked={Boolean(model)}
                onCheckedChange={(checked) =>
                  setModel(checked ? modelCandidate : undefined)
                }
              />
            </label>
          ) : null}
          {permissionCandidate ? (
            <label className="flex items-center justify-between gap-3">
              {t("studio.recipes.pinPermission")}
              <Switch
                aria-label={t("studio.recipes.pinPermission")}
                checked={Boolean(permission)}
                onCheckedChange={(checked) =>
                  setPermission(checked ? permissionCandidate : undefined)
                }
              />
            </label>
          ) : null}
          <ErrorNotice text={error || saveError || ""} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {settingsT("common.cancel")}
            </Button>
            <Button type="submit">{settingsT("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
/**
 * Settings > Recipes (Maintainer, 2 Nov 2026): its own page, not a block inside
 * General. A recipe can be added here, each row says the "/" command that
 * calls it, and import/export sit at the bottom because they are rarely used.
 */
export function CodevalancheRecipesSection() {
  useCodevalancheStudioLocalization()
  const store = useCodevalancheRecipes()
  return <RecipeSettings key={store.scope} store={store} />
}

function RecipeSettings({ store }: { store: ReturnType<typeof useCodevalancheRecipes> }) {
  const [editing, setEditing] = useState<Recipe | null>(null)
  const [adding, setAdding] = useState<Recipe | null>(null)
  const [error, setError] = useState("")
  const canAdd = store.ready && store.recipes.length < RECIPE_LIMIT
  return (
    <section
      className={SETTINGS_PAGE_CLASS}
      aria-label={t("studio.recipes.title")}
      data-testid="codevalanche-recipes-settings"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className={SETTINGS_PAGE_TITLE_CLASS}>
            {t("studio.recipes.title")}
          </h2>
          <p className="mt-1 text-sm text-[var(--cv-fg-muted)]">
            {t("studio.recipes.benefit")}
          </p>
        </div>
        {canAdd ? (
          <Button
            type="button"
            onClick={() =>
              setAdding({ id: crypto.randomUUID(), name: "", text: "" })
            }
          >
            <Plus className="size-[var(--cv-icon)]" aria-hidden />
            {t("studio.recipes.add")}
          </Button>
        ) : null}
      </div>
      <p className="rounded-cv-control bg-[var(--cv-surface-hover)] px-3 py-2 text-sm text-[var(--cv-fg-muted)]">
        {t("studio.recipes.howToUse")}
      </p>
      <ErrorNotice text={error || store.error} />
      {store.ready ? (
        <div className={SETTINGS_CARD_CLASS}>
          {store.recipes.length ? (
            <ul className="divide-y divide-[var(--cv-border-subtle)]">
              {store.recipes.map((recipe) => (
                <li
                  key={recipe.id}
                  data-testid="recipe-row"
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                      <span
                        className="min-w-0 truncate font-medium"
                        title={recipe.name}
                      >
                        {recipe.name}
                      </span>
                      {recipe.command ? (
                        <span className="truncate font-mono text-platform-caption text-[var(--cv-fg-muted)]">
                          /{recipe.command}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-1 block truncate text-platform-caption text-[var(--cv-fg-muted)]">
                      {recipe.text}
                    </span>
                  </span>
                  <span className="flex shrink-0 gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => setEditing(recipe)}
                    >
                      {settingsT("common.edit")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        // No dialog: the delete happens at once and a toast
                        // offers Undo, which puts it back in its place.
                        let index = -1
                        if (
                          store.update((current) => {
                            index = current.findIndex((item) => item.id === recipe.id)
                            return current.filter((item) => item.id !== recipe.id)
                          }, setError)
                        ) {
                          setError("")
                          showUndoToast({
                            message: t("studio.recipes.deleted"),
                            undoLabel: settingsT("settings.favorites.undo"),
                            onUndo: () => {
                              if (index < 0) return
                              store.update((current) => restoreDeletedRecipe(current, recipe, index), setError)
                            },
                          })
                        }
                      }}
                    >
                      {t("studio.core.delete")}
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="p-4 text-sm">{t("studio.recipes.empty")}</p>
          )}
        </div>
      ) : null}
      {store.ready ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-[var(--cv-fg-muted)]">
            {t("studio.recipes.fileHint")}
          </p>
          <div className="flex gap-2">
            {canAdd ? (
              <label className="inline-flex cursor-pointer items-center rounded-cv-control border border-[var(--cv-border-subtle)] px-3 text-sm focus-within:ring-2">
                {settingsT("common.import")}
                <Input
                  className="sr-only"
                  type="file"
                  accept=".json,application/json"
                  aria-label={settingsT("common.import")}
                  onChange={async (e) => {
                    const file = e.target.files?.[0]
                    e.target.value = ""
                    if (!file) return
                    try {
                      if (file.size > RECIPE_FILE_LIMIT)
                        throw new RecipeError("size")
                      const text = await file.text()
                      if (
                        store.update(
                          (current) =>
                            importRecipes(current, text, () =>
                              crypto.randomUUID(),
                            ),
                          setError,
                        )
                      )
                        setError("")
                    } catch (error) {
                      setError(recipeErrorText(error))
                    }
                  }}
                />
              </label>
            ) : null}
            {store.recipes.length ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  try {
                    const url = URL.createObjectURL(
                      new Blob([exportRecipeFile(store.recipes)], {
                        type: "application/json",
                      }),
                    )
                    const link = document.createElement("a")
                    link.href = url
                    link.download = "recipes.json"
                    link.click()
                    setTimeout(() => URL.revokeObjectURL(url), 1000)
                  } catch (e) {
                    setError(recipeErrorText(e))
                  }
                }}
              >
                {t("studio.recipes.export")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {editing ? (
        <CodevalancheRecipeEditor
          key={editing.id}
          recipe={editing}
          title={t("studio.recipes.editTitle")}
          saveError={store.error}
          onClose={() => setEditing(null)}
          onSave={(recipe, fail) =>
            store.update(
              (current) => replaceRecipe(current, editing, recipe),
              fail,
            )
          }
        />
      ) : null}
      {adding ? (
        <CodevalancheRecipeEditor
          key={adding.id}
          recipe={adding}
          title={t("studio.recipes.new")}
          saveError={store.error}
          onClose={() => setAdding(null)}
          onSave={(recipe, fail) =>
            store.update((current) => [...current, recipe], fail)
          }
        />
      ) : null}
    </section>
  )
}
export function CodevalancheUseRecipeDialog({
  recipe,
  onClose,
  onApply,
  error: externalError,
}: {
  recipe: Recipe
  onClose: () => void
  onApply: (text: string) => void
  error?: string
}) {
  useCodevalancheStudioLocalization()
  const id = useId()
  const [values, setValues] = useState<Record<string, string>>({})
  const [error, setError] = useState("")
  const fields = recipeFields(recipe.text)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        closeLabel={t("studio.core.close")}
        className="max-h-[85dvh] overflow-y-auto"
      >
        <DialogTitle>{recipe.name}</DialogTitle>
        <DialogDescription>{t("studio.recipes.review")}</DialogDescription>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            try {
              onApply(fillRecipe(recipe.text, values))
            } catch (error) {
              setError(recipeErrorText(error))
            }
          }}
        >
          {fields.map((field, index) => (
            <label className="block" key={field} htmlFor={`${id}-${index}`}>
              {field === "file" || field === "branch" || field === "description"
                ? t(`studio.recipes.${field}`)
                : field}
              <Input
                id={`${id}-${index}`}
                value={values[field] ?? ""}
                required
                maxLength={20000}
                onChange={(e) =>
                  setValues((current) => ({
                    ...current,
                    [field]: e.target.value,
                  }))
                }
              />
            </label>
          ))}
          <p className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm text-[var(--cv-fg-muted)]">
            {recipe.text}
          </p>
          <ErrorNotice text={externalError || error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {settingsT("common.cancel")}
            </Button>
            {!externalError ? (
              <Button type="submit">{t("studio.recipes.use")}</Button>
            ) : null}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
