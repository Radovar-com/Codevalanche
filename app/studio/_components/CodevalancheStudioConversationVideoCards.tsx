"use client"

import type { ReactNode } from "react"
import { requestStudioVideoOpen } from "./codevalancheStudioVideoOpen"
import { VideoCard } from "./video/VideoCard"
import { useConversationVideos } from "./video/videoShelf"

export default function CodevalancheStudioConversationVideoCards({ scope, workspaceId, conversationId, children }: {
  scope: string; workspaceId: string; conversationId: string; children: ReactNode
}) {
  const videos = useConversationVideos(scope)
  if (!videos.length) return children
  return <div className="my-3 flex w-full flex-wrap gap-3" data-testid="conversation-videos">{videos.map(video =>
    <VideoCard key={video.id} video={video} onOpen={() => requestStudioVideoOpen({ workspaceId, conversationId, start: { projectId: video.id } })} />)}</div>
}
