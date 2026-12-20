export interface WebRemoteAccountIdentity {
  version: 1;
  scope: 'web-remote';
  userId: string;
  sessionId: string;
  aal: 'aal1' | 'aal2';
  mfaRequired: boolean;
  expiresAt: number;
}
export function buildWebRemoteAccountIdentity(input: {
  verifiedUserId: string;
  verifiedClaims: Record<string, unknown>;
  activeSessionIds: string[];
  assurance: { currentLevel: 'aal1' | 'aal2'; nextLevel: 'aal1' | 'aal2' };
  blocked: boolean;
  now?: number;
}): WebRemoteAccountIdentity;
export function createWebRemoteAccountVerifier(options: {
  endpoint: string;
  publishableKey: string;
  fetchImplementation?: typeof fetch;
  now?: () => number;
}): (token: string, options?: { signal?: AbortSignal }) => Promise<WebRemoteAccountIdentity>;
