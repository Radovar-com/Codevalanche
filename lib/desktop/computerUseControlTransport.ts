/* eslint-disable @typescript-eslint/no-explicit-any -- frames are untrusted JSON from the native host pipe; validAck/validView narrow them before any use */
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { createCodevalancheNativeStdioLineFramer } from "./codevalancheNativeStdioTransport.ts";
export const COMPUTER_USE_CONTROL_VERSION = "codevalanche.computer-use.control@1" as const;
type NativeScope = Readonly<{
    hostEpoch: string;
    generation: number | null;
    runId: string | null;
    turnId: string | null;
    sessionId: string | null;
}>;
export type NativeRequest = Readonly<{
    controlSeq: number;
    scope: NativeScope;
    authorityEpoch: number;
    reason: "user_requested" | "run_cancelled" | "owner_exited";
    deadline: number;
}>;
export type NativeAck = Readonly<Omit<NativeRequest, "deadline"> & {
    hostEpoch: string;
    acceptedAt: number;
    fenceInstalledAt: number;
    ownedInputCleanup: "complete" | "pending" | "unavailable";
    completedEffects: readonly number[];
    unknownEffects: readonly number[];
    appliedState: "stopping" | "stopped" | "unknown";
}>;
export type NativeView = Readonly<{
    snapshot: Readonly<{
        hostEpoch: string;
        authorityEpoch: number;
        owner: Readonly<{
            generation: number;
            runId: string;
            turnId: string;
            sessionId: string | null;
        }> | null;
        fenced: boolean;
        admissionClosed: boolean;
        cleanup: "complete" | "pending" | "unavailable";
        inFlightEffects: number;
    }>;
    workerDrained: boolean;
    withdrawalReason: string | null;
    receipts: readonly NativeAck[];
}>;
export function isComputerUseControlSettled(ack: NativeAck, view: NativeView): boolean {
    return ack.appliedState === "stopped" && ack.ownedInputCleanup === "complete" && view.workerDrained
        && view.snapshot.inFlightEffects === 0 && view.snapshot.cleanup === "complete";
}
const integer = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
function validAck(value: any): value is NativeAck {
    return Boolean(value && typeof value.hostEpoch === "string" && value.scope?.hostEpoch === value.hostEpoch
        && integer(value.controlSeq) && value.controlSeq > 0 && integer(value.authorityEpoch)
        && Number.isFinite(value.acceptedAt) && Number.isFinite(value.fenceInstalledAt) && value.fenceInstalledAt >= value.acceptedAt
        && ["complete", "pending", "unavailable"].includes(value.ownedInputCleanup) && ["stopping", "stopped", "unknown"].includes(value.appliedState)
        && Array.isArray(value.completedEffects) && Array.isArray(value.unknownEffects)
        && [...value.completedEffects, ...value.unknownEffects].every(id => integer(id) && id > 0));
}
export function matchesNativeAck(request: NativeRequest, ack: NativeAck): boolean {
    return ack.controlSeq === request.controlSeq && ack.authorityEpoch === request.authorityEpoch && ack.reason === request.reason
        && ack.hostEpoch === request.scope.hostEpoch && (["hostEpoch", "generation", "runId", "turnId", "sessionId"] as const).every(key => (ack.scope[key] ?? null) === (request.scope[key] ?? null));
}
function validView(value: any, boot: string): value is NativeView {
    const snapshot = value?.snapshot, owner = snapshot?.owner;
    return Boolean(snapshot && snapshot.hostEpoch === boot && integer(snapshot.authorityEpoch) && integer(snapshot.inFlightEffects)
        && typeof snapshot.fenced === "boolean" && typeof snapshot.admissionClosed === "boolean" && typeof value.workerDrained === "boolean"
        && ["complete", "pending", "unavailable"].includes(snapshot.cleanup)
        && (owner === null || owner && integer(owner.generation) && owner.generation === snapshot.authorityEpoch && typeof owner.runId === "string" && typeof owner.turnId === "string" && (owner.sessionId === null || typeof owner.sessionId === "string"))
        && (value.withdrawalReason === null || typeof value.withdrawalReason === "string") && Array.isArray(value.receipts)
        && value.receipts.every((ack: unknown) => validAck(ack) && (ack as NativeAck).hostEpoch === boot));
}
/** Dedicated inherited pipes. Every timestamp, effect ID and native epoch comes
 * from NativeControl; the logical JS authority is adapted only by the client. */
export function createComputerUseControlTransport(input: {
    writer: Writable;
    reader: Readable;
    timeoutMs?: number;
    nonce?: string;
}) {
    const nonce = input.nonce ?? randomUUID(), timeoutMs = input.timeoutMs ?? 1000;
    let hostBootId: string | null = null, sequence = 0, disposed = false, negotiation: Promise<boolean> | undefined, lastView: NativeView | undefined;
    const pending = new Map<number, {
        resolve: (value: any) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    function fail(error: Error) { for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
    } pending.clear(); }
    function send(message: Record<string, unknown>): Promise<any> {
        if (disposed)
            return Promise.reject(new Error("computer_use_control_closed"));
        const controlSeq = ++sequence;
        const result = new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(controlSeq); reject(new Error("computer_use_control_timed_out")); }, timeoutMs); pending.set(controlSeq, { resolve, reject, timer }); });
        input.writer.write(JSON.stringify({ protocolVersion: COMPUTER_USE_CONTROL_VERSION, nonce, hostBootId, controlSeq, ...message }) + "\n", error => { if (error)
            fail(new Error("computer_use_control_write_failed")); });
        return result;
    }
    const framer = createCodevalancheNativeStdioLineFramer({ maxFrameBytes: 8192, onLine(line) {
            let value: any;
            try {
                value = JSON.parse(line);
            }
            catch {
                fail(new Error("computer_use_control_invalid"));
                return;
            }
            if (!value || value.protocolVersion !== COMPUTER_USE_CONTROL_VERSION || value.nonce !== nonce || !integer(value.controlSeq))
                return;
            const entry = pending.get(value.controlSeq);
            if (!entry)
                return;
            if (typeof value.hostBootId !== "string" || !value.hostBootId || value.hostBootId.length > 128 || hostBootId !== null && value.hostBootId !== hostBootId)
                return;
            if (value.type === "ready") {
                if (value.controlSeq !== 1 || value.independentControl !== true || value.ownedCleanup !== true || value.effectFrontier !== true)
                    return;
            }
            else if (!["snapshot", "receipt", "error"].includes(value.type) || hostBootId === null)
                return;
            if (!validView(value.view, value.hostBootId) || value.type === "receipt" && !validAck(value.ack))
                return;
            if (lastView && value.view.snapshot.authorityEpoch < lastView.snapshot.authorityEpoch)
                return;
            hostBootId = value.hostBootId;
            lastView = value.view;
            pending.delete(value.controlSeq);
            clearTimeout(entry.timer);
            if (value.type === "error")
                entry.reject(new Error("computer_use_native_control_rejected"));
            else
                entry.resolve(value);
        }, onOverflow() { fail(new Error("computer_use_control_frame_too_large")); } });
    const data = (chunk: Buffer | string) => framer.push(chunk), end = () => { framer.end(); fail(new Error("computer_use_control_closed")); }, error = () => fail(new Error("computer_use_control_io_failed"));
    input.reader.on("data", data);
    input.reader.on("end", end);
    input.reader.on("error", error);
    input.writer.on("error", error);
    function negotiate(): Promise<boolean> { negotiation ??= send({ type: "hello" }).then(() => true, () => false); return negotiation; }
    return {
        negotiate,
        async poll(receiptSeqs: readonly number[] = []): Promise<NativeView> { if (!await negotiate())
            throw new Error("computer_use_priority_control_required"); return (await send({ type: "poll", receiptSeqs })).view; },
        async control(request: NativeRequest): Promise<{
            ack: NativeAck;
            view: NativeView;
        }> {
            if (!await negotiate())
                throw new Error("computer_use_priority_control_required");
            const response = await send({ type: "stop", request });
            if (!matchesNativeAck(request, response.ack))
                throw new Error("computer_use_control_scope_mismatch");
            return { ack: response.ack, view: response.view };
        },
        readView() { return lastView; },
        dispose() { if (disposed)
            return; disposed = true; framer.halt(); fail(new Error("computer_use_control_closed")); input.reader.off("data", data); input.reader.off("end", end); input.reader.off("error", error); },
    };
}
