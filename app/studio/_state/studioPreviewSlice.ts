// Preview slice of the studio reducer: preview session, refresh, toolbar.

import type { StudioAction, StudioState } from "./studioReducer.ts"
import { createInitialStudioInspectorState } from "./studioInspectorSlice.ts"

export function reduceStudioPreview(state: StudioState, action: StudioAction): StudioState {
  switch (action.type) {
    case "preview/setSession":
      return {
        ...state,
        preview: {
          ...state.preview,
          session: action.session,
        },
      }
    case "preview/setMutating":
      return {
        ...state,
        preview: {
          ...state.preview,
          isMutating: action.isMutating,
        },
      }
    case "preview/incrementRefreshKey":
      return {
        ...state,
        preview: {
          ...state.preview,
          refreshKey: state.preview.refreshKey + 1,
        },
      }
    case "preview/setToolbarExpanded":
      return {
        ...state,
        preview: {
          ...state.preview,
          isToolbarExpanded: action.expanded,
        },
      }
    case "preview/toggleToolbarExpanded":
      return {
        ...state,
        preview: {
          ...state.preview,
          isToolbarExpanded: !state.preview.isToolbarExpanded,
        },
      }
    case "preview/resetForWorkspace":
      return {
        ...state,
        preview: {
          ...state.preview,
          session: action.session,
          isMutating: false,
        },
        inspector: createInitialStudioInspectorState(),
      }
    default:
      return state
  }
}
