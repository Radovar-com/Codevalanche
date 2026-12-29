"use client"

import { SubagentPane } from "./SubagentPane"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import dynamic from "next/dynamic"
import { PageCommentModel } from "./usePageCommentImages"
import { CodevalancheStudioArtifactsPane } from "./CodevalancheStudioArtifactsPane.tsx"
import type { ReactNode } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceTreeEntry } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { CodevalancheStudioGitChangesPanel } from "./CodevalancheStudioGitChangesPanel"
import type { AgentChatContainerRenderProps } from "./containers/AgentChatContainer"
import { FileEditorContainer, useFileEditorController } from "./containers/FileEditorContainer"
import { usePreviewController } from "./containers/PreviewContainer"
import type { CodevalancheStudioSideChatController } from "./containers/useCodevalancheStudioSideChat"
import { resolveCodevalancheStudioSideChatActiveTab } from "./codevalancheStudioSideChatTabs"
import { displayCodevalancheStudioSideChatTitle, isCodevalancheStudioPlaceholderConversationTitle } from "./codevalancheStudioConversationTitleDisplay"
import type { CodevalancheStudioBrowserPanelProps } from "./CodevalancheStudioBrowserPanel"
import type { CodevalancheStudioPtyTerminalSurfaceProps } from "./CodevalancheStudioPtyTerminalSurface"
import {
  CodevalancheStudioPaneHeader,
  CodevalancheStudioPaneTabs,
} from "./CodevalancheStudioPaneChrome"
import { CodevalancheStudioFilesPaneHeader } from "./CodevalancheStudioFilesPaneHeader"
import type { CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry"
import { StudioPanelLoadingState } from "./StudioPanelLoadingState"
import { getStudioPanelDescriptor } from "./studioPanelRegistry"
import { ErrorState } from "@/components/ui/screen-states"
import type { CodevalancheStudioAndroidDevicePanelProps } from "./CodevalancheStudioAndroidDevicePanel"

const CodevalancheStudioAndroidDevicePanel = dynamic<CodevalancheStudioAndroidDevicePanelProps>(
  () => import("./CodevalancheStudioAndroidDevicePanel").then(module => module.CodevalancheStudioAndroidDevicePanel),
  { ssr: false },
)

const CodevalancheStudioBrowserPanel = dynamic<CodevalancheStudioBrowserPanelProps>(
  () => import("./CodevalancheStudioBrowserPanel").then((module) => module.CodevalancheStudioBrowserPanel),
  {
    ssr: false,
    loading: () => <StudioPanelLoadingState descriptor={getStudioPanelDescriptor("browser")} withHeader />,
  },
)
const CodevalancheStudioIosDevicePane = dynamic(() => import("./CodevalancheStudioIosDevicePane").then(module => module.CodevalancheStudioIosDevicePane), { ssr: false })

/**
 * The terminal: its header and the shell. Its own chunk because it carries
 * xterm, and `ssr: false` because xterm needs a DOM. The placeholder keeps the
 * header row, so the pane's top edge does not jump while it loads.
 */
const CodevalancheStudioPtyTerminalSurface = dynamic<CodevalancheStudioPtyTerminalSurfaceProps>(
  () => import("./CodevalancheStudioPtyTerminalSurface").then((module) => module.CodevalancheStudioPtyTerminalSurface),
  {
    ssr: false,
    loading: () => <StudioPanelLoadingState descriptor={getStudioPanelDescriptor("terminal")} withHeader />,
  },
)

/** What every pane kind may need from the project on screen; each kind reads its own part. */
export type CodevalancheStudioPaneContentSources = {
  renderProps: AgentChatContainerRenderProps
  selectedWorkspaceId: string
  workspaceName: string
  workspaceRoot: string
  tree: CodevalancheWorkspaceTreeEntry[]
  treeTruncated?: boolean
  selectedPath: string | null
  filesLoading: boolean
  filesUnavailable?: boolean
  onRetryFiles?: () => void
  fileEditorController: ReturnType<typeof useFileEditorController>
  previewUrl: string | null
  previewState: ReturnType<typeof usePreviewController>["state"]
  inspectorState: ReturnType<typeof usePreviewController>["inspectorState"]
  previewDispatch: ReturnType<typeof usePreviewController>["dispatch"]
  previewInspectorEnabled: boolean
  onRefreshPreview: () => void
  /** Owner, 12 Oct 2026: the Browser shows the conversation on screen's tabs, kept under this scope. */
  browserTabsScope?: string
  browserRecordingScope?: string
  onKeepBrowserRecording?: (keep: boolean) => void
  browserConversationId?: string | null
  onOpenBrowserAgent?: CodevalancheStudioBrowserPanelProps["onOpenBrowserAgent"]
  /**
   * The project's conversations. The Terminal shows the conversation on
   * screen's shells, and one created from a New task (not listed when the
   * New task was) takes the New task's shells with it (owner, 14 Oct 2026).
   */
  conversations?: readonly { readonly id: string; readonly title?: string }[]
  sideChat: CodevalancheStudioSideChatController
  /** The selected tab is known even before its conversation can be read. */
  sideChatActiveId?: string | null
  /** Side chats that answered while they were not on screen. */
  sideChatUnread: ReadonlySet<string>
  /** The side chat itself (the shell owns its composer subject and the project's data). */
  renderSideChat: () => ReactNode
  /** The last side chat tab closed: the pane closes with it. */
  onLastSideChatClosed: () => void
}

export type CodevalancheStudioPaneContentProps = CodevalancheStudioPaneContentSources & {
  hidden?: boolean
  kind: CodevalancheStudioPaneKind
  name: string
  controls: ReactNode
}

/** The results pane, on its own or as the Results of the project panel (whose header has the controls then). */
export function CodevalancheStudioResultsContent({ controls, renderProps }: Pick<CodevalancheStudioPaneContentProps, "controls" | "renderProps">) {
  return <PageCommentModel.Provider value={renderProps.currentModelSelection}>
    <CodevalancheStudioArtifactsPane controls={controls} sendPageComments={renderProps.onSubmitPreviewEvidencePrompt}
      composePageComments={renderProps.pageCommentsToComposer ? renderProps.onAddTerminalSelectionToChat : undefined} />
  </PageCommentModel.Provider>
}

/**
 * One pane's content, by kind (owner, 14 Oct 2026). `controls` are the pane's
 * maximize and close buttons; every kind puts them at the end of its one
 * header row, beside its own tabs. Loaded behind a dynamic import by the
 * shell, like the side panel it replaced: the editor, the Browser and the
 * terminal stay out of the first chunk.
 */
export function CodevalancheStudioPaneContent(input: CodevalancheStudioPaneContentProps) {
  const { kind, controls } = input
  if (kind === "tasks") return <SubagentPane controls={controls} />
  if (kind === "artifacts") return <CodevalancheStudioResultsContent controls={controls} renderProps={input.renderProps} />
  if (kind === "ios") return <CodevalancheStudioIosDevicePane workspaceId={input.selectedWorkspaceId} running={Boolean(input.previewUrl)} hidden={input.hidden} controls={controls} />
  if (kind === "android") return (
    <CodevalancheStudioAndroidDevicePanel
      key={`${input.selectedWorkspaceId}:${input.browserConversationId ?? "draft"}`}
      workspaceId={input.selectedWorkspaceId}
      conversationId={input.browserConversationId}
      controls={controls}
    />
  )
  if (kind === "files") {
    const controller = input.fileEditorController
    return (
      <>
        <CodevalancheStudioFilesPaneHeader controls={controls} name={input.name}
          paths={controller.state.openCodeFileTabs} activePath={controller.activeCodeSelectedPath} dirty={controller.isDirty}
          onSelect={path => void controller.onSelectPath(path)} onClose={path => void controller.onCloseTab(path)} />
        {/* A list already read for this project stays; only the editor half waits for the file. */}
        {input.filesLoading && input.tree.length === 0 ? (
          <StudioPanelLoadingState descriptor={getStudioPanelDescriptor("files")} className="min-h-0 flex-1" />
        ) : input.filesUnavailable && input.onRetryFiles ? (
          <ErrorState message={studioT("studio.files.loadProjectFilesFailed")} retryLabel={studioT("studio.core.tryAgain")} onRetry={input.onRetryFiles} />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="codevalanche-pane-files-body">
            <CodevalancheStudioPanelBoundary name="file-editor" resetKey={controller.activeCodeSelectedPath ?? input.selectedPath}>
            <FileEditorContainer
              workspaceId={input.selectedWorkspaceId}
              workspaceName={input.workspaceName}
              workspaceRoot={input.workspaceRoot}
              tree={input.tree}
              treeTruncated={input.treeTruncated}
              selectedPath={input.selectedPath}
              fileLoading={input.filesLoading}
              controller={controller}
            />
            </CodevalancheStudioPanelBoundary>
          </div>
        )}
      </>
    )
  }
  if (kind === "changes") {
    return (
      <>
        {/* 1.1.36, bug 13: the panel draws the header (its tabs and its one Refresh) with these controls. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="codevalanche-pane-changes-body">
          <CodevalancheStudioGitChangesPanel workspaceId={input.selectedWorkspaceId} conversationId={input.browserConversationId} headerControls={controls} />
        </div>
      </>
    )
  }
  if (kind === "browser") {
    return (
      <CodevalancheStudioBrowserPanel
        headerControls={controls}
        selectedWorkspaceId={input.selectedWorkspaceId}
        selectedWorkspaceRoot={input.workspaceRoot}
        selectedWorkspaceName={input.workspaceName}
        tabsScopeKey={input.browserTabsScope}
        recordingScope={input.browserRecordingScope}
        recordingModel={input.renderProps.currentModelSelection.isCurrent &&
          input.renderProps.currentModelSelection.workspaceId===input.selectedWorkspaceId &&
          input.renderProps.currentModelSelection.conversationId===input.browserConversationId
          ? input.renderProps.currentModelSelection.modelChoice : null}
        recordingHidden={input.hidden}
        onKeepRecording={input.onKeepBrowserRecording}
        conversationId={input.browserConversationId}
        onOpenBrowserAgent={input.onOpenBrowserAgent}
        previewUrl={input.previewUrl}
        previewState={input.previewState}
        inspectorState={input.inspectorState}
        previewDispatch={input.previewDispatch}
        previewInspectorEnabled={input.previewInspectorEnabled}
        onSubmitPreviewEvidencePrompt={input.renderProps.onSubmitPreviewEvidencePrompt}
        onAddToComposer={input.renderProps.onAddTerminalSelectionToChat}
        onRefreshPreview={input.onRefreshPreview}
      />
    )
  }
  if (kind === "terminal") {
    // The terminal's own header row carries "Terminal" (its sessions as tabs
    // from the second), "+", ⋮ and these controls. It starts a shell when it
    // opens and takes Settings' CLI sign-in; closing the pane hides it and
    // every shell keeps running on the host. It shows the conversation on
    // screen's shells only. What the agent runs is in the conversation's own
    // steps, not here.
    return (
      <CodevalancheStudioPtyTerminalSurface
        workspaceRoot={input.workspaceRoot}
        autoOpen
        acceptsCliSignIn
        onAddSelectionToChat={input.renderProps.onAddTerminalSelectionToChat}
        headerControls={controls}
        conversation={{
          workspaceId: input.selectedWorkspaceId,
          conversationId: input.browserConversationId ?? null,
          conversations: input.conversations,
        }}
      />
    )
  }
  if (kind === "chat") {
    const sideChat = input.sideChat
    return (
      <>
        <CodevalancheStudioSideChatPaneHeader controls={controls}
          tabs={sideChat.tabs} conversations={input.conversations} unread={input.sideChatUnread}
          activeId={sideChat.conversationId ?? resolveCodevalancheStudioSideChatActiveTab(sideChat.tabs, input.sideChatActiveId)}
          onSelect={sideChat.selectTab} onAdd={sideChat.addTab}
          onClose={(conversationId) => { if (!sideChat.closeTab(conversationId)) input.onLastSideChatClosed() }} />
        <CodevalancheStudioPanelBoundary name="side-chat" resetKey={sideChat.conversationId}>
          <SideChatBody renderSideChat={input.renderSideChat} />
        </CodevalancheStudioPanelBoundary>
      </>
    )
  }
  return null
}

function SideChatBody({ renderSideChat }: Pick<CodevalancheStudioPaneContentProps, "renderSideChat">) {
  return renderSideChat()
}

export function CodevalancheStudioSideChatPaneHeader(input: {
  controls?: ReactNode
  tabs: readonly string[]
  conversations?: readonly { readonly id: string; readonly title?: string }[]
  unread: ReadonlySet<string>
  activeId: string | null
  onSelect: (conversationId: string) => void
  onClose: (conversationId: string) => void
  onAdd: () => void
}) {
  const tabs = input.tabs.map((id, index) => {
    const title = input.conversations?.find(conversation => conversation.id === id)?.title
    return {
      id,
      label: title && !isCodevalancheStudioPlaceholderConversationTitle(title)
        ? displayCodevalancheStudioSideChatTitle(title)
        : studioT("studio.panes.sideChat.tabLabel", { number: index + 1 }),
      marked: input.unread.has(id),
    }
  })
  return <CodevalancheStudioPaneHeader controls={input.controls}>
    <CodevalancheStudioPaneTabs testId="codevalanche-pane-chat-tabs" ariaLabel={studioT("studio.panes.sideChat.tabs")}
      tabs={tabs} activeId={input.activeId} onSelect={input.onSelect} onClose={input.onClose}
      onAdd={input.onAdd} addLabel={studioT("studio.panes.sideChat.newTab")} />
  </CodevalancheStudioPaneHeader>
}
