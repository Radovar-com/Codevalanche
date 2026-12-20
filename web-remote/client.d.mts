export interface WebRemoteClientState { readonly status: 'unpaired'|'pairing'|'matching'|'waiting'|'connecting'|'connected'|'offline'|'revoked'|'expired'|'error'; readonly matchingCode?: string; readonly error?: string }
export interface WebRemoteResponse { status: number; body: unknown }
export class WebRemoteClient {
 constructor(options: {auth: {credentials(): Promise<{token:string;sessionId:string;userId:string}>}; keyStore: {loadOrCreate():Promise<unknown>; readonly replayStore: unknown}; config: {relayOrigin:string}; WebSocketImpl?: typeof WebSocket; random?: () => number; wakeEvents?: EventTarget | null});
 readonly state: WebRemoteClientState;
 subscribe(callback:(state:WebRemoteClientState)=>void):()=>void;
 pair(code:string):Promise<void>;
 confirmPairing():Promise<void>;
 cancelPairing():Promise<void>;
 request(input:{method:'GET'|'POST';path:string;body?:unknown;signal?:AbortSignal}):Promise<WebRemoteResponse>;
 reconnect():Promise<void>;
 /** Tab visible / online / page restored: probe the link, replace it if silent. */
 wake():Promise<void>;
 activity():Promise<void>;
 logout():Promise<void>;
 dispose():void;
}
