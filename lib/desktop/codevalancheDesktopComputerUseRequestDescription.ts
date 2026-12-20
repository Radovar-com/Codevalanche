import type {
  CodevalancheComputerUseError,
  CodevalancheComputerUseRequestEnvelope,
} from "./codevalancheDesktopComputerUseProtocol.ts"
import type { CodevalancheWorkspaceComputerUseActionDescriptor } from
  "../codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

/**
 * The one transport failure whose outcome is genuinely UNKNOWN (18.4).
 *
 * The native host applies the input and only then captures the observation it
 * replies with (`computer-use-host/src/lib.rs:251,257`), and the client timeout
 * expires the WAIT, not the operation: no cancel is sent and the host is not
 * stopped. So a timed-out action may already have landed.
 */
export function isComputerUseRequestTimeout(error: unknown): boolean {
  const reason = error instanceof Error ? error.message : String(error ?? "")
  return reason === "computer_use_host_request_timed_out"
}

export function describeComputerUseTransportFailure(
  error: unknown,
): CodevalancheComputerUseError {
  if (error instanceof Error && error.message === "computer_use_host_request_cancelled") return {
    code: "interrupted",
    message: "Computer Use was cancelled and its worker was retired. An effect may already have been applied; its outcome is unknown. Observe again before any new action and do not repeat an uncertain effect.",
    retryable: false,
  }
  const reason = error instanceof Error ? error.message : String(error ?? "")
  if (isComputerUseRequestTimeout(error)) {
    return {
      code: "interrupted",
      message:
        "The Computer Use host did not answer in time. The outcome is unknown: the action may already have been applied and only the reply was lost. Observe the window again before deciding whether to repeat it.",
      retryable: true,
    }
  }
  // A write that failed is a host that is already gone, whatever the OS called
  // the errno. It gets the same copy and the same retryable verdict as an exit;
  // it is a separate code because the two are diagnosed differently and the
  // client should not have to lie about which one it saw.
  if (
    reason === "computer_use_host_exited"
    || reason === "computer_use_host_stopped"
    || reason === "computer_use_host_write_failed"
  ) {
    return {
      code: "unavailable",
      message:
        "The Computer Use host stopped. Codevalanche will start it again on the next request; begin a new session before acting.",
      retryable: true,
    }
  }
  if (reason === "computer_use_host_unavailable" || reason === "computer_use_host_spawn_failed") {
    return {
      code: "unavailable",
      message:
        "Codevalanche could not start the Computer Use host. Check that Computer Use is enabled in Settings and that the app was installed completely.",
      retryable: false,
    }
  }
  if (reason === "computer_use_protocol_mismatch") {
    return {
      code: "protocol_mismatch",
      message:
        "The Computer Use host speaks a different protocol than this build of Codevalanche. Update the app.",
      retryable: false,
    }
  }
  if (reason === "computer_use_host_response_invalid"
    || reason === "computer_use_host_response_too_large"
    || reason === "computer_use_response_invalid") {
    return {
      code: "capture_failed",
      message:
        "The Computer Use host sent a reply Codevalanche could not read. The session was closed; begin a new one.",
      retryable: true,
    }
  }
  if (reason === "computer_use_request_id_duplicate") {
    return {
      code: "request_invalid",
      message: "Two Computer Use requests reused one identifier. Retry the action.",
      retryable: true,
    }
  }
  return {
    code: "unavailable",
    message: "Computer Use could not reach the desktop host. Nothing was clicked or typed.",
    retryable: true,
  }
}

/**
 * What the person is about to approve, as a locale key and its parameters.
 *
 * This is the only place the desktop says what the agent intends before the
 * input is injected, so it has to be specific enough to refuse. Two rules hold
 * it together: it never echoes typed text, because the agent types passwords,
 * card numbers and personal data into fields the user asked it to fill; and it
 * names the request the approval is actually blocking, which for an app
 * approval is `begin_session` - that case used to fall through to null and the
 * approval card asked the user to hand over a whole application without saying
 * what for. It returns a key rather than a sentence because the card around
 * it is translated: an English action line between a Romanian question and
 * Romanian buttons is the one row the reader cannot use.
 */
export function describeComputerUseRequest(
  request: CodevalancheComputerUseRequestEnvelope["request"],
): CodevalancheWorkspaceComputerUseActionDescriptor | null {
  if (request.type === "begin_session") return { key: "studio.core.computerUseActionTakeControl" }
  if (request.type === "launch_app") return { key: "studio.core.computerUseActionOpenApplication" }
  if (request.type === "stop_session") return { key: "studio.core.computerUseActionStopControl" }
  if (request.type === "observe") return { key: "studio.core.computerUseActionScreenshot" }
  if (request.type !== "act" || !Array.isArray(request.actions)) return null
  const useApplication = { key: "studio.core.computerUseActionUseApplication" } as const
  const action = request.actions[0]
  if (!action || typeof action !== "object" || !("type" in action)) return useApplication
  const type = String(action.type)
  if (type === "click" && "x" in action && "y" in action) {
    const count = Number(("count" in action ? action.count : 1) ?? 1)
    const key = "button" in action && action.button === "right"
      ? "studio.core.computerUseActionRightClick"
      : "button" in action && action.button === "middle"
        ? "studio.core.computerUseActionMiddleClick"
        : count >= 3
          ? "studio.core.computerUseActionTripleClick"
          : count === 2
            ? "studio.core.computerUseActionDoubleClick"
            : "studio.core.computerUseActionClick"
    return { key, params: { x: String(action.x), y: String(action.y) } }
  }
  if (type === "drag" && "fromX" in action && "toX" in action) {
    return {
      key: "studio.core.computerUseActionDrag",
      params: {
        fromX: String(action.fromX),
        fromY: String(action.fromY),
        toX: String(action.toX),
        toY: String(action.toY),
      },
    }
  }
  if (type === "scroll") return { key: "studio.core.computerUseActionScroll" }
  // The characters themselves never leave this function: the agent types secrets
  // into fields the user pointed it at, and this descriptor is written to the
  // session registry where anyone who can see the workspace can read it. Only
  // the length travels, as the plural count.
  if (type === "type" && "text" in action && typeof action.text === "string") {
    return {
      key: "studio.core.computerUseActionType",
      params: { count: action.text.length },
    }
  }
  if (type === "press" && "keys" in action && Array.isArray(action.keys)) {
    return {
      key: "studio.core.computerUseActionPress",
      params: { keys: action.keys.map((key: unknown) => String(key)).join("+") },
    }
  }
  if (type === "invoke") return { key: "studio.core.computerUseActionInvoke" }
  if (type === "set_value") return { key: "studio.core.computerUseActionSetValue" }
  return useApplication
}
