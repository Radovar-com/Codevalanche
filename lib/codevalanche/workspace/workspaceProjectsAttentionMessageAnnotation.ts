export type ProjectsAttentionMessageAnnotation = {
  v: 1
  kind: "projects_attention"
  blockRef: string
  publicationReceiptRef: string
  /** Starts with `projects-attention:`. */
  messageId: string
}
