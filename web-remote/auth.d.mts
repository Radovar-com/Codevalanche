export interface WebRemoteOAuthAttempt {
  verifier: string;
  state: string;
  redirectUri: string;
  expiresAt: number;
}
export interface WebRemoteAuthKeyStore {
  saveOAuthAttempt(attempt: WebRemoteOAuthAttempt): Promise<void>;
  takeOAuthAttempt(): Promise<WebRemoteOAuthAttempt | null>;
  forgetKeys(): Promise<void>;
}
export type WebRemoteAuthState = { status: 'signed-out' } | { status: 'mfa'; factorType: 'totp' | 'phone' } | { status: 'ready' };
export class WebRemoteAccountAuth {
  constructor(options: {
    accountOrigin: string;
    publishableKey: string;
    viewerOrigin: string;
    keyStore: WebRemoteAuthKeyStore;
    fetchImplementation?: typeof fetch;
    cryptoProvider?: Crypto;
    now?: () => number;
  });
  readonly state: WebRemoteAuthState;
  signIn(email: string, password: string): Promise<void>;
  verifyMfa(code: string): Promise<void>;
  credentials(): Promise<{ token: string; sessionId: string; userId: string }>;
  beginGoogleRedirect(): Promise<string>;
  completeOAuthCallback(callbackUrl: string): Promise<void>;
  signOut(): Promise<void>;
  dispose(): void;
}
