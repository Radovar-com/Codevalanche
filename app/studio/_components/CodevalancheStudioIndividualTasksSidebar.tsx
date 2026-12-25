"use client"

import { useId, type ReactElement } from "react"
import { Plus, Search } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { StatusPill } from "@/components/ui/status"
import { EmptyState } from "@/components/ui/screen-states"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { formatCodevalancheStudioNumber, translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioSidebarConversationEntry } from "./codevalancheStudioSidebarOrganizerModel"
import { CodevalancheStudioSidebarFocusOptions, sortFocusConversations, type FocusOptions } from "./CodevalancheStudioSidebarFocusOptions"
import { CodevalancheStudioSidebarFocusSection } from "./CodevalancheStudioSidebarFocusSection"
import { CodevalancheStudioProjectSidebarList, type ProjectSidebarListCard } from "./CodevalancheStudioProjectSidebarList"
import { CodevalancheStudioProjectCardContext, type CodevalancheStudioProjectCardSource } from "./CodevalancheStudioProjectSidebarCardParts"
import { projectSidebarGroupOf, projectSidebarStatusOf } from "./codevalancheStudioProjectSidebarGroupsModel"
import type { ProjectSidebarView } from "./codevalancheStudioProjectSidebarView"
import type { SidebarCardFacts } from "./codevalancheStudioSidebarCardModel"

/**
 * Standalone tasks span several app-managed workspaces; each row retains its own workspace.
 * Synced with Projects (SPEC-BARA-STANGA): unified project cards, status-grouped list
 * (Waiting on you, Working, Queued, Done + Closed N › at bottom), and Grouped/Flat view.
 */
export function CodevalancheStudioIndividualTasksSidebar({
  entries,
  factsOf,
  renderRow,
  onNew,
  onSearch,
  options,
  updateOptions,
  view = "grouped",
  onViewChange,
  onPointerEnter,
  onPointerMove,
  onPointerLeave,
}: {
  entries: CodevalancheStudioSidebarConversationEntry[]
  factsOf?: (entry: CodevalancheStudioSidebarConversationEntry) => SidebarCardFacts
  renderRow: (entry: CodevalancheStudioSidebarConversationEntry) => ReactElement
  onNew: () => void
  onSearch: () => void
  options: FocusOptions
  updateOptions: (patch: Partial<FocusOptions>) => void
  view?: ProjectSidebarView
  onViewChange?: (view: ProjectSidebarView) => void
  onPointerEnter?: () => void
  onPointerMove?: () => void
  onPointerLeave?: () => void
}) {
  const titleId = useId()
  const pageTitleId = useId()
  const sorted = sortFocusConversations(entries.map(entry => entry.conversation), options)
  const entryById = new Map(entries.map(entry => [entry.conversation.id, entry]))
  // Audit 23 Nov 2026: with no task yet, the counts, search and sorting were all
  // that showed. One sentence and one way to start instead.
  if (entries.length === 0) return <div className="cv-sb min-h-0 flex-1 overflow-y-auto" data-testid="sidebar-individual-tasks"
    onPointerEnter={onPointerEnter} onPointerMove={onPointerMove} onPointerLeave={onPointerLeave}>
    <div className="cv-sb-focus-head"><span className="cv-sb-focus-name">{t("studio.core.tasks")}</span></div>
    <EmptyState testId="sidebar-individual-tasks-empty" message={t("studio.sidebar.noTasksYet")}
      actionLabel={t("studio.core.newIndividualTask")} onAction={onNew} />
  </div>
  const orderedEntries = sorted.map(conversation => entryById.get(conversation.id)!).filter(Boolean)

  const cardSources = new Map<string, CodevalancheStudioProjectCardSource>()
  const describeCard = (entry: CodevalancheStudioSidebarConversationEntry): ProjectSidebarListCard => {
    const facts = factsOf?.(entry) ?? { closed: false, signal: null, unread: false, updatedAt: entry.conversation.updatedAt }
    const ownRunFailed = entry.conversation.lastRunFailed === true
    cardSources.set(entry.conversation.id, {
      status: projectSidebarStatusOf({ signal: facts.signal, agent: null, ownRunFailed }),
      closed: facts.closed,
      agent: false,
      fast: false,
      worktreePath: null,
    })
    return {
      item: entry.conversation.id,
      createdAt: entry.conversation.createdAt ?? null,
      closed: facts.closed,
      group: projectSidebarGroupOf({ signal: facts.signal, agent: null, ownRunFailed }),
      render: () => renderRow(entry),
    }
  }

  const pinnedEntries = orderedEntries.filter(entry => entry.conversation.pinned)
  const regularEntries = orderedEntries.filter(entry => !entry.conversation.pinned)
  const pinnedCards = pinnedEntries.map(describeCard)
  const listCards = regularEntries.map(describeCard)
  const openPinned = pinnedCards.filter(card => !card.closed)
  // The bar counts what sits under it: with Pinned above, only the other open tasks.
  const openCount = listCards.filter(card => !card.closed).length

  return (
    <div
      className="cv-sb min-h-0 flex-1 overflow-y-auto"
      data-testid="sidebar-individual-tasks"
      data-show-metadata={options.metadata}
      onPointerEnter={onPointerEnter}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
    >
      {/* 24 Nov 2026 (Maintainer): the same frame as a project — the page title on top, Pinned,
          then the rest under its own bar, so pinned tasks no longer run into the others. */}
      <section aria-labelledby={pageTitleId} className="cv-sb-focus-section cv-sb-project-sidebar">
        <div className="cv-sb-focus-sticky">
          <div className="cv-sb-focus-head" data-testid="sidebar-individual-tasks-title">
            <h2 id={pageTitleId} className="cv-sb-focus-name m-0">{t("studio.core.tasks")}</h2>
          </div>
        </div>

        <CodevalancheStudioProjectCardContext.Provider value={cardSources}>
          {openPinned.length ? (
            <CodevalancheStudioSidebarFocusSection groupHeader testId="sidebar-individual-pinned" label={t("studio.core.pinnedConversations")}>
              <div className="cv-sb-cards cv-sb-cards--compact">
                {openPinned.map(card => <div key={card.item}>{card.render()}</div>)}
              </div>
            </CodevalancheStudioSidebarFocusSection>
          ) : null}

          <section aria-labelledby={titleId} className="cv-sb-project-tasks" data-testid="sidebar-individual-rest">
            <div className="cv-sb-project-task-bar" data-testid="sidebar-individual-task-bar">
              <h2 id={titleId}>{t(openPinned.length ? "studio.activity.otherTasks" : "studio.boards.filterAll")}</h2>
              <StatusPill className="cv-sb-focus-tab-count" data-testid="sidebar-individual-tasks-count">
                {formatCodevalancheStudioNumber(openCount)}
              </StatusPill>
              <div className="cv-sb-project-task-actions">
                <CodevalancheStudioSidebarFocusOptions
                  options={options}
                  update={updateOptions}
                  defaultSort={view === "flat" ? "created" : "updated"}
                  view={onViewChange ? { value: view, onChange: onViewChange } : undefined}
                />
                <Button
                  variant="native"
                  size="unstyled"
                  type="button"
                  className={cn("cv-sb-focus-icon", PLATFORM_FOCUS_RING_INSET_CLASS)}
                  aria-label={t("studio.boards.searchConversations")}
                  title={t("studio.boards.searchConversations")}
                  onClick={onSearch}
                >
                  <Search aria-hidden="true" />
                </Button>
                <Button
                  variant="native"
                  size="unstyled"
                  type="button"
                  className={cn("cv-sb-focus-icon", PLATFORM_FOCUS_RING_INSET_CLASS)}
                  aria-label={t("studio.core.newIndividualTask")}
                  title={t("studio.core.newIndividualTask")}
                  onClick={onNew}
                >
                  <Plus aria-hidden="true" />
                </Button>
              </div>
            </div>
  
            <div className="cv-sb-project-content-inner" data-testid="sidebar-individual-list">
              <CodevalancheStudioProjectSidebarList
                workspaceId="individual-tasks"
                cards={[...listCards, ...pinnedCards.filter(card => card.closed)]}
                view={view}
                sort={options}
                emptyMessage={t("studio.projectSettings.window.barEmptyNoCoordinator")}
              />
            </div>
          </section>
        </CodevalancheStudioProjectCardContext.Provider>
      </section>
    </div>
  )
}
