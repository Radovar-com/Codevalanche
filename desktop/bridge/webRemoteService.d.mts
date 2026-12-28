import type { WebRemoteSnapshot, WebRemoteInvitation } from '../../lib/desktop/codevalancheDesktopWebRemoteContracts.ts';
interface WebRemoteAccountIdentity {
  version: 1;
  scope: 'web-remote';
  userId: string;
  sessionId: string;
  aal: 'aal1' | 'aal2';
  mfaRequired: boolean;
  expiresAt: number;
}
export interface WebRemoteService {
  enable(): Promise<Omit<WebRemoteSnapshot, 'available'>>;
  disable(): void;
  snapshot(): Omit<WebRemoteSnapshot, 'available'>;
  openPairing(): Promise<WebRemoteInvitation>;
  approve(id: string, code: string): Promise<void>;
  deny(id: string): void;
  revoke(id: string): void;
  signOutAllBrowsers(): void;
}
export function createWebRemoteService(options: {
  privateRoot: string;
  readBuildGate: () => boolean;
  readOwner: () => string | null;
  verifyAccount: (token: string, options: {signal: AbortSignal}) => Promise<WebRemoteAccountIdentity>;
  relayConfig: {url: string; roomId: string; hostToken: string};
  dispatch: (route: {method: 'GET' | 'POST';path: string;body?: unknown;signal: AbortSignal}) => Promise<{status: number;text: string}>;
}): WebRemoteService;
