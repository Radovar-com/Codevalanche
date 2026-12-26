"use client"

import { Component, type ReactNode } from "react"
import { CodevalancheStudioAssistantParagraph } from "./CodevalancheStudioChatMessageView"

// A parser or renderer failure belongs to one reply. Retry Markdown on
// changed text without remounting healthy children on each streamed update.
type MarkdownBoundaryState = { text: string; failed: boolean }

export class AssistantMarkdownBoundary extends Component<{ text: string; children: ReactNode }, MarkdownBoundaryState> {
  override state = { text: this.props.text, failed: false }

  static getDerivedStateFromProps(props: { text: string }, state: MarkdownBoundaryState) {
    return props.text === state.text ? null : { text: props.text, failed: false }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  override render() {
    return this.state.failed
      ? <CodevalancheStudioAssistantParagraph>{this.props.text}</CodevalancheStudioAssistantParagraph>
      : this.props.children
  }
}
