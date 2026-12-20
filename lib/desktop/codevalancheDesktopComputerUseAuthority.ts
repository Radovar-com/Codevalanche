import { type CodevalancheComputerUseRequestEnvelope, type CodevalancheComputerUseResponseEnvelope } from "./codevalancheDesktopComputerUseProtocol.ts";
import type { ComputerUseControlRequest, ComputerUseStopAck } from "./computerUseControlContracts.ts"
import type { ComputerUseOwnerAdmission } from "./computerUseAuthorityContracts.ts"

/**
 * Something the host said without being asked: the user pressed Esc and the
 * host ended its session, or the host process itself went away.
 */
export type CodevalancheDesktopComputerUseHostEvent =
  | Readonly<{ type: "session_stopped"; sessionId: string; reason: string }>
  | Readonly<{ type: "host_exited" }>
  | Readonly<{ type: "host_stop_unknown"; reason: string }>
  | Readonly<{ type: "host_stop_ack"; ack: ComputerUseStopAck }>
  /** Client has validated this physical latch against its current native boot
   * and generation. It announces fencing, not successful owned cleanup. */
  | Readonly<{ type: "physical_escape"; hostEpoch: string; nativeAuthorityEpoch: number }>

export type CodevalancheDesktopComputerUseHostPort = Readonly<{
  request: (
    envelope: CodevalancheComputerUseRequestEnvelope,
    signal?: AbortSignal,
    admission?: ComputerUseOwnerAdmission,
  ) => Promise<CodevalancheComputerUseResponseEnvelope>
  stop: () => Promise<void>
  /** Independent CU-C02 lane; never enqueue behind an ordinary host request.
   * The process client validates native boot/epoch and maps the logical scope. */
  control?: (request: ComputerUseControlRequest) => Promise<ComputerUseStopAck>
  /**
   * Whether Computer Use is switched on in Settings right now. The runtime's
   * port answers it; a port without it (a test fake, a caller that vouches for
   * the switch itself) is taken as on.
   */
  readEnabled?: () => Promise<boolean>
  /** Subscribe to host events; returns the unsubscribe. */
  onEvent?: (listener: (event: CodevalancheDesktopComputerUseHostEvent) => void) => () => void
  /** Whether a host process is running now. Asking never starts one. */
  isRunning?: () => boolean
}>
