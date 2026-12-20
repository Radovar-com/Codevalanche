import type { WebRemoteOAuthAttempt } from './auth.mjs'
export class WebRemoteKeyStore {
  constructor(options?: { indexedDB?: IDBFactory; cryptoProvider?: Crypto; databaseName?: string });
  readonly replayStore: {
    load(room: string, device: string, epoch: number, direction: string): Promise<number>;
    save(room: string, device: string, epoch: number, direction: string, sequence: number): Promise<void>;
  };
  loadOrCreate(): Promise<{ signing: CryptoKeyPair; exchange: CryptoKeyPair }>;
  saveOAuthAttempt(attempt: WebRemoteOAuthAttempt): Promise<void>;
  takeOAuthAttempt(): Promise<WebRemoteOAuthAttempt | null>;
  forgetKeys(): Promise<void>;
  close(): void;
}
