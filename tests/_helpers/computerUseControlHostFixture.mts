import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createCodevalancheDesktopComputerUseHostClient } from "../../lib/desktop/codevalancheDesktopComputerUseHost.ts";
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version, type CodevalancheComputerUseRequestEnvelope } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts";
import { COMPUTER_USE_CONTROL_VERSION as controlVersion, type NativeRequest, type NativeAck, type NativeView } from "../../lib/desktop/computerUseControlTransport.ts";
// Transport producer only. Actual NativeControl/accepted-ledger proofs run in
// the Rust composition fixture; these unit tests grade the JS adapter.
export function fakeControlChild(priority = true, boot = "boot") {
    const events = new EventEmitter(), stdout = new PassThrough(), receipts = new PassThrough();
    const state = { held: false, humanCtrlHeld: true, blocked: false, effectsInFlight: 0, acceptedUp: true,
        effectWrites: [] as string[], kills: 0, controlCalls: 0, fenced: false, closed: false, physical: false,
        nativeRequests: [] as NativeRequest[], deferredHello: undefined as any, deferHello: false };
    const nativeOwner = { generation: 11, runId: "run", turnId: "turn", sessionId: "session" };
    let lastNativeSeq = 0;
    const stored = new Map<number, NativeRequest>();
    function maintain() { if (state.fenced && state.acceptedUp && !state.effectsInFlight)
        state.held = false; }
    function ack(request: NativeRequest): NativeAck {
        return { ...request, hostEpoch: boot, acceptedAt: 1234, fenceInstalledAt: 1235,
            ownedInputCleanup: state.held ? "unavailable" : "complete", completedEffects: [41], unknownEffects: [42],
            appliedState: state.held || state.effectsInFlight ? "unknown" : "stopped" };
    }
    function view(): NativeView {
        const owner = state.effectWrites.length && !(state.fenced && !state.blocked && !state.held && !state.effectsInFlight) ? nativeOwner : null;
        return { snapshot: { hostEpoch: boot, authorityEpoch: 11, owner, fenced: state.fenced,
                admissionClosed: state.fenced, cleanup: state.held ? "unavailable" : "complete", inFlightEffects: state.effectsInFlight },
            workerDrained: !state.blocked && owner === null, withdrawalReason: state.physical ? "escape_pressed" : state.fenced ? "user_requested" : null,
            receipts: [...stored.values()].map(previous => ack(previous)) };
    }
    function reply(request: any, body: Record<string, unknown>) {
        receipts.write(JSON.stringify({ protocolVersion: controlVersion, nonce: request.nonce, hostBootId: boot,
            controlSeq: request.controlSeq, ...body }) + "\n");
    }
    const control = new Writable({ write(chunk, _encoding, done) {
            const request = JSON.parse(String(chunk));
            if (request.type === "hello") {
                if (state.deferHello)
                    state.deferredHello = request;
                else
                    reply(request, { type: "ready", independentControl: true, ownedCleanup: true, effectFrontier: true, view: view() });
            }
            else if (request.type === "poll") {
                maintain();
                reply(request, { type: "snapshot", view: view() });
            }
            else {
                const wanted = request.request as NativeRequest;
                if (wanted.scope.hostEpoch !== boot || wanted.authorityEpoch !== 11 || wanted.controlSeq <= lastNativeSeq) {
                    reply(request, { type: "error", error: { code: "interrupted" }, view: view() });
                }
                else {
                    state.controlCalls++;
                    state.nativeRequests.push(wanted);
                    lastNativeSeq = wanted.controlSeq;
                    state.fenced = true;
                    stored.set(wanted.controlSeq, wanted);
                    reply(request, { type: "receipt", ack: ack(wanted), view: view() });
                }
            }
            done();
        } });
    const stdin = new Writable({ write(chunk, _encoding, done) {
            const request = JSON.parse(String(chunk));
            if (["act", "begin_session", "launch_app", "open_app"].includes(request.request.type)) {
                state.effectWrites.push(request.requestId);
                state.held = true;
            }
            else if (request.request.type === "shutdown")
                stdout.write(JSON.stringify({ protocolVersion: version, requestId: request.requestId, response: { type: "shutdown" } }) + "\n");
            else
                stdout.write(JSON.stringify({ protocolVersion: version, requestId: request.requestId, response: { type: "apps", apps: [] } }) + "\n");
            done();
        }, final(done) { state.closed = true; setImmediate(() => events.emit("close")); done(); } });
    const child = { stdin, stdout, stderr: new PassThrough(), stdio: priority ? [stdin, stdout, null, control, receipts] : undefined,
        kill() { state.kills++; return false; }, once: (name: string, listener: (...args: unknown[]) => void) => events.once(name, listener) };
    return { state, child, view, close: () => events.emit("close"), helloReady() {
            reply(state.deferredHello, { type: "ready", independentControl: true, ownedCleanup: true, effectFrontier: true, view: view() });
        } };
}
export function fixture(priority = true) {
    const fake = fakeControlChild(priority);
    const client = createCodevalancheDesktopComputerUseHostClient({ executablePath: "fake", stateDir: "fake",
        requestTimeoutMs: 500, controlTimeoutMs: 100, shutdownTimeoutMs: 70, spawnImpl: () => fake.child });
    return { ...fake, client };
}
export const admission = { runId: "run", workspaceId: "workspace", generation: 3 };
export const envelope = (requestId: string, type = "act"): CodevalancheComputerUseRequestEnvelope => ({ protocolVersion: version, requestId, runId: "run", turnId: "turn", request: { type, sessionId: "session", appId: "app" } });
export const stopRequest = (controlSeq = 1) => ({ controlSeq, scope: { kind: "run" as const, ...admission, sessionId: "session" }, authorityEpoch: 7,
    reason: "user_requested" as const, deadline: Date.now() + 1000 });
export const checkpoint = () => new Promise<void>(resolve => setImmediate(resolve));
