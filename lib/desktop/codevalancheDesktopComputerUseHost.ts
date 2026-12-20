import { getEnvironment } from '../config/environment.ts'
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts";
import type { Readable, Writable } from "node:stream";
import { buildCodevalancheDesktopNativeChildEnv } from "./codevalancheDesktopNativeChildEnv.ts";
import { createComputerUseControlTransport, isComputerUseControlSettled, matchesNativeAck, type NativeRequest, type NativeAck, type NativeView } from "./computerUseControlTransport.ts";
import type { ComputerUseControlRequest, ComputerUseStopAck } from "./computerUseControlContracts.ts";
import type { ComputerUseOwnerAdmission } from "./computerUseAuthorityContracts.ts";
import { CODEVALANCHE_COMPUTER_USE_HOST_EVENT_REQUEST_ID, parseCodevalancheComputerUseResponse, type CodevalancheComputerUseRequestEnvelope, type CodevalancheComputerUseResponseEnvelope, } from "./codevalancheDesktopComputerUseProtocol.ts";
import type { CodevalancheDesktopComputerUseHostEvent } from "./codevalancheDesktopComputerUseAuthority.ts";
type HostEvent = CodevalancheDesktopComputerUseHostEvent | Readonly<{
    type: "host_stop_unknown";
    reason: string;
}> | Readonly<{
    type: "host_stop_ack";
    ack: ComputerUseStopAck;
}> | Readonly<{
    type: "physical_escape";
    hostEpoch: string;
    nativeAuthorityEpoch: number;
}>;
import { createCodevalancheNativeStdioCorrelator, createCodevalancheNativeStdioExitOrdering, createCodevalancheNativeStdioLineFramer, createCodevalancheNativeStdioStderrSink, } from "./codevalancheNativeStdioTransport.ts";
/**
 * One frame's ceiling, not the whole conversation's.
 *
 * It was a bound on the ACCUMULATED buffer, which is a different and wrong
 * property: several complete replies can legitimately arrive in one stdout
 * chunk, and a screenshot reply is large, so two of them together could refuse
 * a session in which neither was oversized. The framer bounds the unfinished
 * frame instead — the same distinction `codevalancheNativeKernelClient.ts`
 * documents at its own read loop.
 */
const MAX_COMPUTER_USE_RESPONSE_FRAME_BYTES = 48 * 1024 * 1024;
const COMPUTER_USE_REQUEST_TIMEOUT_MS = 30000;
const COMPUTER_USE_HOST_MAX_RESTARTS = 3;
/**
 * The restart budget is per WINDOW, not per app lifetime (CU-14). Three
 * restarts in a lifetime meant that a host killed four times over a long day
 * stayed dead until the app restarted, while every refusal promised "it will
 * start again on the next request". A crash loop is still stopped: at most
 * `maxRestarts` restarts within this window.
 */
const COMPUTER_USE_HOST_RESTART_WINDOW_MS = 10 * 60000;
/**
 * How long after `exit` this client waits for `close` before publishing the
 * terminal refusal anyway.
 *
 * `exit` means the process is gone; `close` means its stdio is drained. A reply
 * the host had already written can still be in the pipe at `exit`, and
 * publishing the refusal there LOST it — the caller was told the host died
 * about a request the host had answered. Waiting for `close` fixes that, and
 * this grace is the backstop for a stream that never closes at all, so a
 * pathological host cannot leave a request pending forever.
 */
const COMPUTER_USE_HOST_CLOSE_GRACE_MS = 2000;
/**
 * A failure with the code the classifier matches on, plus the child's own
 * diagnostics.
 *
 * `message` is EXACTLY the code and nothing else, because
 * `describeComputerUseTransportFailure` classifies on string equality: growing
 * the message with a stderr tail would silently demote every failure to the
 * generic branch. The diagnostics ride on `detail`.
 */
export class CodevalancheDesktopComputerUseHostError extends Error {
    readonly code: string;
    readonly detail: string;
    constructor(code: string, detail?: string) {
        super(code);
        this.name = "CodevalancheDesktopComputerUseHostError";
        this.code = code;
        this.detail = detail ?? code;
    }
}
export type CodevalancheDesktopComputerUseChild = Readonly<{
    stdin: Writable;
    stdout: Readable;
    stderr: Readable;
    stdio?: readonly (Readable | Writable | null | undefined)[];
    kill: (signal?: NodeJS.Signals | number) => boolean;
    once: (event: string, listener: (...args: unknown[]) => void) => unknown;
}>;
export type CodevalancheDesktopComputerUseSpawn = (executablePath: string, args: readonly string[], options: {
    env: NodeJS.ProcessEnv;
    stdio: [
        "pipe",
        "pipe",
        "pipe",
        "pipe",
        "pipe"
    ];
    windowsHide: true;
}) => CodevalancheDesktopComputerUseChild;
type CodevalancheDesktopComputerUseHostClient = ReturnType<typeof createCodevalancheDesktopComputerUseHostClient>;
let sharedHostClient: {
    key: string;
    client: CodevalancheDesktopComputerUseHostClient;
} | null = null;
export function getOrCreateCodevalancheDesktopComputerUseHostClient(input: {
    executablePath: string;
    stateDir: string;
    env?: NodeJS.ProcessEnv;
    spawnImpl?: CodevalancheDesktopComputerUseSpawn;
}): CodevalancheDesktopComputerUseHostClient {
    const key = `${input.executablePath.trim()}\n${input.stateDir.trim()}`;
    if (sharedHostClient) {
        if (sharedHostClient.key !== key)
            throw new Error("computer_use_host_identity_conflict");
        return sharedHostClient.client;
    }
    const client = createCodevalancheDesktopComputerUseHostClient(input);
    sharedHostClient = { key, client };
    return client;
}
export async function __resetCodevalancheDesktopComputerUseHostForTests(): Promise<void> {
    const current = sharedHostClient;
    sharedHostClient = null;
    await current?.client.stop();
}
/**
 * One long-lived NDJSON conversation with the native Computer Use host.
 *
 * The host is a separate process that dies for reasons the desktop does not
 * control: the user kills it, a capture backend faults, the secure desktop
 * tears the session down. Before, a single exit turned this client into a
 * permanent tombstone - every later request rejected `computer_use_host_stopped`
 * for the whole life of the sidecar, so Computer Use stayed dead until the app
 * restarted and nothing in the UI said why. The client now replaces a dead
 * child on the next request when no input is unresolved, within a restart budget.
 *
 * LOT 7B. The transport is the shared one (`codevalancheNativeStdioTransport.ts`):
 * a bounded line framer, a stderr sink that actually drains the pipe, a request
 * correlator and the output-before-exit ordering guard. Not one code, message or
 * byte of the `codevalanche.computer-use@1` wire changed; what changed is that
 * stderr is no longer able to block the child, the frame bound is per frame, and
 * a reply already written cannot be lost to the exit that followed it.
 */
export function createCodevalancheDesktopComputerUseHostClient(input: {
    executablePath: string;
    stateDir: string;
    env?: NodeJS.ProcessEnv;
    spawnImpl?: CodevalancheDesktopComputerUseSpawn;
    maxRestarts?: number;
    /** Test seam for the per-frame bound. Production uses the 48 MiB default. */
    maxResponseFrameBytes?: number;
    /** Test seam for the per-request deadline. Production uses 30 s. */
    requestTimeoutMs?: number;
    controlTimeoutMs?: number;
    shutdownTimeoutMs?: number;
    /** Test seam: the window the restart budget applies to. Production uses 10 minutes. */
    restartWindowMs?: number;
    /** Test seam for the clock the restart window is measured on. */
    now?: () => number;
}) {
    const executablePath = input.executablePath.trim();
    const stateDir = input.stateDir.trim();
    if (!executablePath || !stateDir)
        throw new Error("computer_use_host_path_invalid");
    const spawnImpl = input.spawnImpl ?? defaultSpawn;
    const maxRestarts = Number.isSafeInteger(input.maxRestarts) && Number(input.maxRestarts) >= 0
        ? Number(input.maxRestarts)
        : COMPUTER_USE_HOST_MAX_RESTARTS;
    const maxResponseFrameBytes = Number.isSafeInteger(input.maxResponseFrameBytes)
        && Number(input.maxResponseFrameBytes) > 0
        ? Number(input.maxResponseFrameBytes)
        : MAX_COMPUTER_USE_RESPONSE_FRAME_BYTES;
    const requestTimeoutMs = Number.isSafeInteger(input.requestTimeoutMs)
        && Number(input.requestTimeoutMs) > 0
        ? Number(input.requestTimeoutMs)
        : COMPUTER_USE_REQUEST_TIMEOUT_MS;
    const restartWindowMs = Number.isSafeInteger(input.restartWindowMs)
        && Number(input.restartWindowMs) > 0
        ? Number(input.restartWindowMs)
        : COMPUTER_USE_HOST_RESTART_WINDOW_MS;
    const now = input.now ?? Date.now;
    const listeners = new Set<(event: HostEvent) => void>();
    const publishEvent = (event: HostEvent) => {
        for (const listener of [...listeners]) {
            try {
                listener(event);
            }
            catch {
                // A listener that throws must not take the transport down with it.
            }
        }
    };
    type Connection = {
        child: CodevalancheDesktopComputerUseChild;
        correlator: ReturnType<typeof createCodevalancheNativeStdioCorrelator<CodevalancheComputerUseResponseEnvelope>>;
        /** The child's own stderr, bounded and redacted, for attribution. */
        describe: (code: string) => CodevalancheDesktopComputerUseHostError;
        dispose: (error: CodevalancheDesktopComputerUseHostError) => void;
        control: ReturnType<typeof createComputerUseControlTransport> | null;
        effectDispatched: boolean;
        cleanupConfirmed: boolean;
        fenced: boolean;
        ended: boolean;
        nativeSeq: number;
        admissions: Map<string, CapturedAdmission>;
        nativeRequests: Map<number, NativeBinding>;
        lastPhysicalEpoch?: number;
        watch?: ReturnType<typeof setInterval>;
        whenClosed: Promise<void>;
        expectedRetirement: boolean;
        retirement?: Promise<void>;
    };
    type CapturedAdmission = ComputerUseOwnerAdmission & {
        turnId: string;
        requestId: string;
    };
    type NativeBinding = {
        native: NativeRequest;
        logical?: ComputerUseControlRequest;
        ack?: NativeAck;
        lastPublished?: string;
        logicalAck?: ComputerUseStopAck;
    };
    const logicalBindings = new Map<number, {
        connection: Connection;
        binding: NativeBinding;
    }>();
    let lastLogicalControlSeq = 0;
    const admissionKey = (value: ComputerUseOwnerAdmission) => JSON.stringify([value.runId, value.workspaceId, value.generation]);
    let connection: Connection | null = null;
    let closed = false;
    let unresolvedOwnedInput = false;
    let shutdown: Promise<void> | undefined;
    /** When each restart (every spawn after the first) happened. */
    const restartTimes: number[] = [];
    /** Why the last attempt to have a host failed, so a refusal can say. */
    let lastSpawnFailure: CodevalancheDesktopComputerUseHostError | null = null;
    function openConnection(): Connection | null {
        let child: CodevalancheDesktopComputerUseChild;
        try {
            const childEnv = buildCodevalancheDesktopNativeChildEnv(input.env ?? getEnvironment());
            childEnv.CODEVALANCHE_COMPUTER_USE_STATE_DIR = stateDir;
            childEnv.CODEVALANCHE_COMPUTER_USE_CONTROL_PIPES = "1";
            child = spawnImpl(executablePath, [], {
                env: childEnv as NodeJS.ProcessEnv,
                stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
                windowsHide: true,
            });
        }
        catch (error) {
            // A spawn that throws used to throw out of the FACTORY, so a missing or
            // unrunnable binary crashed whatever was constructing the client instead
            // of refusing the request that needed it.
            lastSpawnFailure = new CodevalancheDesktopComputerUseHostError("computer_use_host_spawn_failed", `computer_use_host_spawn_failed: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
        const correlator = createCodevalancheNativeStdioCorrelator<CodevalancheComputerUseResponseEnvelope>({
            defaultTimeoutMs: requestTimeoutMs,
            timeoutError: () => new CodevalancheDesktopComputerUseHostError("computer_use_host_request_timed_out"),
            unrefTimers: true,
        });
        const stderrSink = createCodevalancheNativeStdioStderrSink();
        const describe = (code: string): CodevalancheDesktopComputerUseHostError => new CodevalancheDesktopComputerUseHostError(code, stderrSink.describe(code));
        let disposed = false;
        let closeGrace: ReturnType<typeof setTimeout> | undefined;
        const dispose = (error: CodevalancheDesktopComputerUseHostError): void => {
            if (disposed)
                return;
            disposed = true;
            if (current.effectDispatched && !current.cleanupConfirmed)
                unresolvedOwnedInput = true;
            if (connection === current)
                connection = null;
            if (closeGrace)
                clearTimeout(closeGrace);
            if (current.watch)
                clearInterval(current.watch);
            framer.halt();
            correlator.failAll(error);
            current.control?.dispose();
        };
        const framer = createCodevalancheNativeStdioLineFramer({
            maxFrameBytes: maxResponseFrameBytes,
            onLine: (line) => {
                let response: CodevalancheComputerUseResponseEnvelope;
                try {
                    response = parseCodevalancheComputerUseResponse(JSON.parse(line));
                }
                catch (error) {
                    failConnection(current, describe(error instanceof Error && error.message.startsWith("computer_use_")
                        ? error.message
                        : "computer_use_host_response_invalid"));
                    return;
                }
                // Something the host said on its own (the user pressed Esc). It is
                // an event for the listeners, never a reply to a waiting request.
                if (response.requestId === CODEVALANCHE_COMPUTER_USE_HOST_EVENT_REQUEST_ID) {
                    if (response.response.type === "session_stopped") {
                        publishEvent({
                            type: "session_stopped",
                            sessionId: response.response.sessionId,
                            reason: response.response.reason,
                        });
                    }
                    if (response.response.type === "error" && response.response.error.message === "computer_use_owned_input_cleanup_unconfirmed") {
                        publishEvent({ type: "host_stop_unknown", reason: response.response.error.message });
                    }
                    return;
                }
                // A reply nobody is waiting for is discarded, as it always was: a
                // duplicate or post-timeout answer must not re-settle anything.
                correlator.settle(response.requestId, response);
            },
            onOverflow: (overflow) => {
                failConnection(current, new CodevalancheDesktopComputerUseHostError("computer_use_host_response_too_large", `computer_use_host_response_too_large: discarded ${overflow.discardedBytes} bytes,`
                    + ` frame bound is ${overflow.maxFrameBytes} bytes`));
            },
        });
        // The pipe is DRAINED, not merely opened. An unread stderr pipe stops the
        // child dead once the OS buffer fills, which then reads as a timeout on
        // whatever request happened to be in flight, and also delays `close`.
        stderrSink.attach(child.stderr);
        // Flush what the child already said, THEN refuse every waiter, THEN let the
        // next request respawn. Publishing the refusal first is what lost a reply
        // that was sitting in the pipe behind the exit.
        const exitOrdering = createCodevalancheNativeStdioExitOrdering<string>({
            flushOutput: () => framer.end(),
            refusePending: () => { },
            publishExit: (code) => {
                const wasLive = !disposed && connection === current;
                current.ended = true;
                const unconfirmed = current.effectDispatched && !current.cleanupConfirmed;
                if (unconfirmed)
                    unresolvedOwnedInput = true;
                dispose(describe(code));
                if (wasLive && !closed && !current.expectedRetirement)
                    publishEvent(unconfirmed
                        ? { type: "host_stop_unknown", reason: "computer_use_owned_input_cleanup_unconfirmed" }
                        : { type: "host_exited" });
            },
            exitError: (code) => describe(code),
        });
        const controlWriter = child.stdio?.[3] as Writable | undefined;
        const controlReader = child.stdio?.[4] as Readable | undefined;
        const current: Connection = { child, correlator, describe, dispose,
            effectDispatched: false, cleanupConfirmed: false, fenced: false, ended: false, nativeSeq: 0, admissions: new Map(), nativeRequests: new Map(),
            whenClosed: new Promise(resolve => { child.once("close", () => resolve()); }), expectedRetirement: false,
            control: controlWriter && controlReader ? createComputerUseControlTransport({
                writer: controlWriter, reader: controlReader, timeoutMs: input.controlTimeoutMs,
            }) : null };
        child.stdout.on("data", (chunk: Buffer | string) => framer.push(chunk));
        // A dead pipe reports itself by EMITTING. With no listener, Node threw the
        // EPIPE out of band from whatever tick the write failed on.
        child.stdin.on("error", () => {
            failConnection(current, describe("computer_use_host_write_failed"));
        });
        child.once("error", () => {
            failConnection(current, describe("computer_use_host_spawn_failed"));
        });
        child.once("exit", () => {
            // Not the terminal point. `close` is, because the reply may still be in
            // the pipe; this only bounds how long we wait for it.
            closeGrace = setTimeout(() => exitOrdering.publish("computer_use_host_exited"), COMPUTER_USE_HOST_CLOSE_GRACE_MS);
            closeGrace.unref?.();
        });
        child.once("close", () => exitOrdering.publish("computer_use_host_exited"));
        return current;
    }
    connection = openConnection();
    function acquireConnection(): Connection | null {
        if (closed)
            return null;
        if (connection)
            return connection;
        if (unresolvedOwnedInput)
            return null;
        const current = now();
        while (restartTimes.length > 0 && current - restartTimes[0]! >= restartWindowMs) {
            restartTimes.shift();
        }
        if (restartTimes.length >= maxRestarts)
            return null;
        restartTimes.push(current);
        connection = openConnection();
        return connection;
    }
    function acceptAck(active: Connection, binding: NativeBinding, ack: NativeAck, view: NativeView): ComputerUseStopAck | undefined {
        if (!matchesNativeAck(binding.native, ack) || view.snapshot.hostEpoch !== ack.hostEpoch)
            throw active.describe("computer_use_control_scope_mismatch");
        binding.ack = ack;
        active.fenced ||= view.snapshot.admissionClosed || view.snapshot.fenced;
        const settled = isComputerUseControlSettled(ack, view);
        if (settled) {
            active.cleanupConfirmed = true;
            unresolvedOwnedInput = false;
        }
        if (!binding.logical)
            return;
        const wanted = binding.logical;
        const logical: ComputerUseStopAck = { hostEpoch: ack.hostEpoch, nativeAuthorityEpoch: ack.authorityEpoch,
            controlSeq: wanted.controlSeq, scope: wanted.scope, authorityEpoch: wanted.authorityEpoch, reason: wanted.reason,
            acceptedAt: ack.acceptedAt, fenceInstalledAt: ack.fenceInstalledAt, ownedInputCleanup: ack.ownedInputCleanup,
            completedEffects: ack.completedEffects, unknownEffects: ack.unknownEffects,
            appliedState: settled ? "stopped" : ack.appliedState === "stopped" ? "unknown" : ack.appliedState };
        binding.logicalAck = logical;
        const fingerprint = JSON.stringify(logical);
        if (binding.lastPublished !== fingerprint) {
            binding.lastPublished = fingerprint;
            publishEvent({ type: "host_stop_ack", ack: logical });
        }
        return logical;
    }
    function acceptView(active: Connection, view: NativeView) {
        if (connection !== active)
            return;
        active.fenced ||= view.snapshot.fenced || view.snapshot.admissionClosed;
        if (view.withdrawalReason === "escape_pressed" && view.snapshot.authorityEpoch > 0 && active.lastPhysicalEpoch !== view.snapshot.authorityEpoch) {
            active.lastPhysicalEpoch = view.snapshot.authorityEpoch;
            publishEvent({ type: "physical_escape", hostEpoch: view.snapshot.hostEpoch, nativeAuthorityEpoch: view.snapshot.authorityEpoch });
        }
        for (const ack of view.receipts) {
            const binding = active.nativeRequests.get(ack.controlSeq);
            if (binding)
                acceptAck(active, binding, ack, view);
        }
    }
    function capturedForScope(active: Connection, scope: ComputerUseControlRequest["scope"]): CapturedAdmission | undefined {
        if (scope.kind === "host")
            return;
        const captured = active.admissions.get(admissionKey(scope));
        if (!captured)
            throw active.describe("computer_use_control_scope_mismatch");
        return captured;
    }
    async function nativeRequest(active: Connection, reason: NativeRequest["reason"], deadline: number, captured?: CapturedAdmission, sessionId?: string): Promise<NativeRequest> {
        if (!active.control || active.ended)
            throw active.describe("computer_use_owned_input_cleanup_unconfirmed");
        const view = await active.control.poll([...active.nativeRequests.keys()].slice(-32));
        acceptView(active, view);
        const snapshot = view.snapshot, owner = snapshot.owner;
        if (captured && owner && (owner.runId !== captured.runId || owner.turnId !== captured.turnId || sessionId !== undefined && owner.sessionId !== sessionId))
            throw active.describe("computer_use_control_scope_mismatch");
        if (captured && sessionId !== undefined && !owner)
            throw active.describe("computer_use_control_scope_mismatch");
        return { controlSeq: ++active.nativeSeq, scope: { hostEpoch: snapshot.hostEpoch, generation: captured && owner ? owner.generation : null,
                runId: captured && owner ? owner.runId : null, turnId: captured && owner ? owner.turnId : null, sessionId: captured && owner ? owner.sessionId : null },
            authorityEpoch: snapshot.authorityEpoch, reason, deadline };
    }
    async function sendNativeControl(active: Connection, binding: NativeBinding) {
        if (!active.control)
            throw active.describe("computer_use_priority_control_required");
        active.nativeRequests.set(binding.native.controlSeq, binding);
        const response = await active.control.control(binding.native);
        active.fenced = true;
        acceptAck(active, binding, response.ack, response.view);
        // Fence acknowledgment frees stale callers; SDK/cleanup stays owned.
        active.correlator.failAll(active.describe("computer_use_host_request_cancelled"));
        watchNativeFence(active);
        return binding;
    }
    async function control(active: Connection, request: ComputerUseControlRequest): Promise<ComputerUseStopAck> {
        const wanted = structuredClone(request);
        if (!Number.isSafeInteger(wanted.controlSeq) || wanted.controlSeq <= 0 || !Number.isSafeInteger(wanted.authorityEpoch) || wanted.authorityEpoch < 0
            || !Number.isSafeInteger(wanted.deadline) || wanted.deadline < 0)
            throw active.describe("computer_use_control_request_invalid");
        const old = logicalBindings.get(wanted.controlSeq);
        if (old) {
            if (JSON.stringify(old.binding.logical) !== JSON.stringify(wanted))
                throw active.describe("computer_use_control_scope_mismatch");
            if (old.binding.logicalAck)
                return old.binding.logicalAck;
            throw active.describe("computer_use_owned_input_cleanup_unconfirmed");
        }
        if (wanted.controlSeq <= lastLogicalControlSeq)
            throw active.describe("computer_use_control_scope_mismatch");
        const captured = capturedForScope(active, wanted.scope);
        lastLogicalControlSeq = wanted.controlSeq;
        const native = await nativeRequest(active, wanted.reason, wanted.deadline, captured, wanted.scope.kind === "run" ? wanted.scope.sessionId : undefined);
        const binding: NativeBinding = { native, logical: wanted };
        logicalBindings.set(wanted.controlSeq, { connection: active, binding });
        await sendNativeControl(active, binding);
        return binding.logicalAck!;
    }
    function watchNativeFence(active: Connection) {
        if (active.watch || !active.control)
            return;
        let polling = false;
        active.watch = setInterval(() => {
            if (polling || closed || active.ended)
                return;
            polling = true;
            void active.control!.poll([...active.nativeRequests.keys()].slice(-32)).then(view => {
                acceptView(active, view);
                if (active.cleanupConfirmed && active.watch) {
                    clearInterval(active.watch);
                    active.watch = undefined;
                }
            }, () => {
                if (active.watch) {
                    clearInterval(active.watch);
                    active.watch = undefined;
                }
                if (active.effectDispatched && !active.cleanupConfirmed) {
                    active.fenced = true;
                    unresolvedOwnedInput = true;
                    publishEvent({ type: "host_stop_unknown", reason: "computer_use_owned_input_cleanup_unconfirmed" });
                }
            }).finally(() => { polling = false; });
        }, 20);
        active.watch.unref?.();
    }
    async function drain(active: Connection, captured?: CapturedAdmission) {
        if (active.cleanupConfirmed)
            return;
        const deadline = Date.now() + (input.shutdownTimeoutMs ?? 1000);
        if (!active.nativeRequests.size) {
            const native = await nativeRequest(active, "owner_exited", deadline, captured);
            await sendNativeControl(active, { native });
        }
        while (!active.ended) {
            const view = await active.control!.poll([...active.nativeRequests.keys()].slice(-32));
            acceptView(active, view);
            if (active.cleanupConfirmed)
                return;
            if (Date.now() >= deadline)
                break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw active.describe("computer_use_owned_input_cleanup_unconfirmed");
    }
    function retireSettled(active: Connection): Promise<void> {
        if (active.retirement)
            return active.retirement;
        if (!active.cleanupConfirmed)
            return Promise.reject(active.describe("computer_use_owned_input_cleanup_unconfirmed"));
        active.expectedRetirement = true;
        if (active.watch) {
            clearInterval(active.watch);
            active.watch = undefined;
        }
        active.retirement = (async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(active.describe("computer_use_host_retirement_unconfirmed")), input.shutdownTimeoutMs ?? 1000);
            });
            active.child.stdin.end();
            (active.child.stdio?.[3] as Writable | undefined)?.end();
            try {
                await Promise.race([active.whenClosed, deadline]);
                active.dispose(active.describe("computer_use_host_stopped"));
            }
            finally {
                if (timer)
                    clearTimeout(timer);
            }
        })().catch(error => { active.retirement = undefined; throw error; });
        return active.retirement;
    }
    function failConnection(active: Connection, error: CodevalancheDesktopComputerUseHostError) {
        active.correlator.failAll(error);
        if (!active.effectDispatched) {
            active.dispose(error);
            active.child.stdin.end();
            active.child.kill();
            return;
        }
        active.fenced = true;
        void drain(active).then(() => {
            active.child.stdin.end();
            (active.child.stdio?.[3] as Writable | undefined)?.end();
            active.dispose(error);
        }, () => {
            unresolvedOwnedInput = true;
            if (connection === active && !closed)
                publishEvent({ type: "host_stop_unknown", reason: "computer_use_owned_input_cleanup_unconfirmed" });
        });
    }
    function cancelRequest(active: Connection, envelope: CodevalancheComputerUseRequestEnvelope, error: CodevalancheDesktopComputerUseHostError, captured?: CapturedAdmission) {
        active.correlator.fail(envelope.requestId, error);
        if (!active.effectDispatched) {
            // No input ever admitted by this connection; replacement is safe.
            active.dispose(error);
            active.child.stdin.end();
            active.child.kill();
            return;
        }
        active.fenced = true;
        // Preserve all pipes and the process owner while cleanup is unresolved.
        // Cancellation withdraws this exact request, never a reused request ID.
        void drain(active, captured).catch(() => {
            unresolvedOwnedInput = true;
            if (connection === active && !closed)
                publishEvent({ type: "host_stop_unknown", reason: "computer_use_owned_input_cleanup_unconfirmed" });
        });
    }
    return {
        async request(envelope: CodevalancheComputerUseRequestEnvelope, signal?: AbortSignal, admission?: ComputerUseOwnerAdmission) {
            envelope = structuredClone(envelope);
            const captured: CapturedAdmission | undefined = admission ? Object.freeze({ ...admission, turnId: envelope.turnId, requestId: envelope.requestId }) : undefined;
            if (signal?.aborted)
                return Promise.reject(new CodevalancheDesktopComputerUseHostError("computer_use_host_request_cancelled"));
            if (closed)
                return Promise.reject(new CodevalancheDesktopComputerUseHostError("computer_use_host_stopped"));
            if (unresolvedOwnedInput && !connection)
                throw new CodevalancheDesktopComputerUseHostError("computer_use_owned_input_cleanup_unconfirmed");
            const needsControl = !["hello", "list_apps", "list_windows", "list_rules", "observe", "shutdown", "stop_session", "interrupt_turn"].includes(envelope.request.type);
            let active = acquireConnection();
            if (needsControl && active?.fenced && active.cleanupConfirmed) {
                // A fresh request may start a fresh boot, never replay the old effect.
                // Wait for the retired owner to exit normally before spawning it.
                await retireSettled(active);
                active = acquireConnection();
            }
            if (!active) {
                return Promise.reject(lastSpawnFailure ?? new CodevalancheDesktopComputerUseHostError("computer_use_host_unavailable"));
            }
            if (captured) {
                if (captured.runId !== envelope.runId || !captured.workspaceId || !Number.isSafeInteger(captured.generation) || captured.generation < 0)
                    throw active.describe("computer_use_owner_admission_invalid");
                active.admissions.set(admissionKey(captured), captured);
            }
            // A caller using the original management API still fences before its
            // ordinary shutdown/stop can queue behind a capture or action.
            if (["shutdown", "stop_session"].includes(envelope.request.type)
                && active.effectDispatched && !active.cleanupConfirmed)
                await drain(active);
            if (needsControl) {
                if (unresolvedOwnedInput)
                    throw new CodevalancheDesktopComputerUseHostError("computer_use_owned_input_cleanup_unconfirmed");
                if (active.fenced)
                    throw new CodevalancheDesktopComputerUseHostError("computer_use_host_fenced");
                if (!active.control || !await active.control.negotiate())
                    throw new CodevalancheDesktopComputerUseHostError("computer_use_priority_control_required");
                watchNativeFence(active);
                // The handshake yielded: cancellation or Stop may have won meanwhile.
                if (signal?.aborted)
                    throw new CodevalancheDesktopComputerUseHostError("computer_use_host_request_cancelled");
                if (closed || connection !== active || active.fenced)
                    throw new CodevalancheDesktopComputerUseHostError("computer_use_host_fenced");
            }
            if (active.correlator.has(envelope.requestId)) {
                return Promise.reject(new CodevalancheDesktopComputerUseHostError("computer_use_request_id_duplicate"));
            }
            const reply = active.correlator.open(envelope.requestId);
            const abort = () => cancelRequest(active, envelope, new CodevalancheDesktopComputerUseHostError("computer_use_host_request_cancelled"), captured);
            signal?.addEventListener("abort", abort, { once: true });
            if (needsControl) {
                active.effectDispatched = true;
                active.cleanupConfirmed = false;
            }
            active.child.stdin.write(`${JSON.stringify(envelope)}\n`, (error) => {
                if (!error)
                    return;
                active.correlator.fail(envelope.requestId, active.describe("computer_use_host_write_failed"));
            });
            return reply.catch((error: unknown) => {
                if (error instanceof Error && error.message === "computer_use_host_request_timed_out") {
                    cancelRequest(active, envelope, active.describe("computer_use_host_request_timed_out"), captured);
                }
                throw error;
            }).finally(() => { signal?.removeEventListener("abort", abort); });
        },
        control(request: ComputerUseControlRequest) {
            const active = connection;
            if (!active)
                return Promise.reject(new CodevalancheDesktopComputerUseHostError("computer_use_host_unavailable"));
            return control(active, request);
        },
        stop(): Promise<void> {
            if (shutdown)
                return shutdown;
            closed = true;
            shutdown = (async () => {
                const active = connection;
                if (!active) {
                    if (unresolvedOwnedInput)
                        throw new CodevalancheDesktopComputerUseHostError("computer_use_owned_input_cleanup_unconfirmed");
                    return;
                }
                if (active.effectDispatched && !active.cleanupConfirmed) {
                    try {
                        await drain(active);
                    }
                    catch {
                        unresolvedOwnedInput = true;
                        publishEvent({ type: "host_stop_unknown", reason: "computer_use_owned_input_cleanup_unconfirmed" });
                        throw new CodevalancheDesktopComputerUseHostError("computer_use_owned_input_cleanup_unconfirmed");
                    }
                }
                // Only the supervisor's settled receipt authorizes releasing the owner.
                // EOF then runs the native fallible shutdown path before normal exit.
                active.child.stdin.end();
                (active.child.stdio?.[3] as Writable | undefined)?.end();
                active.dispose(new CodevalancheDesktopComputerUseHostError("computer_use_host_stopped"));
                // No input was ever admitted by this connection, so the native
                // side holds nothing to reconcile: terminating it is safe, as in
                // cancelRequest/failConnection. With admitted input the owner is
                // kept and exits naturally after its own fallible cleanup.
                if (!active.effectDispatched)
                    active.child.kill();
                listeners.clear();
            })().catch(error => { shutdown = undefined; throw error; });
            return shutdown;
        },
        onEvent(listener: (event: HostEvent) => void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        isRunning() {
            return !closed && connection !== null;
        },
    };
}
const defaultSpawn: CodevalancheDesktopComputerUseSpawn = (executablePath, args, options) => (spawnCodevalancheBackgroundProcess(executablePath, args, options) as ChildProcessWithoutNullStreams);
