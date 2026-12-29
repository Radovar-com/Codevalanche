import type { PcMessage } from '../../lib/generated/contracts/desktop-host/pc-receipts.ts'
import type { WebRemoteAuthState } from '../auth.mjs'
import type { WebRemoteClientState, WebRemoteResponse } from '../client.mjs'
export interface WebRemoteRuntime {
  auth: {
    readonly state: WebRemoteAuthState;
    signIn(email: string, password: string): Promise<void>;
    verifyMfa(code: string): Promise<void>;
    beginGoogleRedirect(): Promise<string>;
    signOut(): Promise<void>;
  };
  client: {
    readonly state: WebRemoteClientState;
    subscribe(callback: (state: WebRemoteClientState) => void): () => void;
    pair(code: string): Promise<void>;
    confirmPairing(): Promise<void>;
    cancelPairing(): Promise<void>;
    reconnect(): Promise<void>;
    activity(): Promise<void>;
    logout(): Promise<void>;
    request(input: { method: 'GET' | 'POST'; path: string; body?: unknown; signal?: AbortSignal }): Promise<WebRemoteResponse>;
  };
}
export type RemoteMessage = PcMessage
export type RemoteConversation = { id: string; workspaceId: string; title: string; modelId: string | null; permissionMode: string | null; reasoningEffort?: string; updatedAt?: string; lastRunId?: string; messages: RemoteMessage[] }
export type RemoteOptions = { workspaces: { id: string; rootDir: string; name: string }[]; conversations: RemoteConversation[]; defaultModelId: string | null }
