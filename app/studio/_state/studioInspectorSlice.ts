// Inspector slice of the studio reducer: the single Annotate mode.
//
// Annotate mode is on or off; what a click in it produces is a chip in the
// chat composer, which the chat container owns. RETIRED HERE (2026-09-25): the
// annotation draft, the mini composer's open flag, the numbered pin ledger and
// the notice line the Browser panel's annotation dock rendered.

import type { StudioAction, StudioState } from "./studioReducer.ts"
import type { StudioInspectorState } from "./studioReducer.ts"

export function createInitialStudioInspectorState(): StudioInspectorState {
  return {
    mode: null,
    ready: false,
    runtimeError: null,
  }
}

export function reduceStudioInspector(state: StudioState, action: StudioAction): StudioState {
  switch (action.type) {
    case "inspector/setMode":
      return {
        ...state,
        inspector: {
          ...state.inspector,
          mode: action.mode,
        },
      }
    case "inspector/toggleMode":
      return {
        ...state,
        inspector: {
          ...state.inspector,
          mode: state.inspector.mode === action.mode ? null : action.mode,
          runtimeError: null,
        },
      }
    case "inspector/setReady":
      return {
        ...state,
        inspector: {
          ...state.inspector,
          ready: action.ready,
        },
      }
    case "inspector/setRuntimeError":
      return {
        ...state,
        inspector: {
          ...state.inspector,
          runtimeError: action.error,
        },
      }
    case "inspector/clearSelection":
      return {
        ...state,
        inspector: {
          ...state.inspector,
          runtimeError: null,
        },
      }
    case "inspector/resetForSession":
      return {
        ...state,
        inspector: {
          ...state.inspector,
          ready: false,
          runtimeError: null,
        },
      }
    case "inspector/reset":
      return {
        ...state,
        inspector: createInitialStudioInspectorState(),
      }
    default:
      return state
  }
}
