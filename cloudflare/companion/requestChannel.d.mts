import type {CompanionEncryptedTransport,RelayResponse} from './transport.mjs';
export interface RelayByteRequest {method:'GET'|'POST';path:string;headers:Readonly<Record<string,string>>;bodyBase64:string;}
export type RelayByteReply = RelayResponse;
export type RelayCancelReason = 'aborted'|'timeout'|'desktop_selection_changed';
export interface AuthenticatedRelayExchange {readonly requestId:string;readonly response:Promise<RelayByteReply>;cancel(reason:RelayCancelReason):void|Promise<void>;}
export interface AuthenticatedRelayChannel {
 openRequest(request:RelayByteRequest,context:{signal:AbortSignal;timeoutMs:number}):AuthenticatedRelayExchange;
 close():void;
}
export function createAuthenticatedRelayChannel(transport:CompanionEncryptedTransport,options?:{signal?:AbortSignal}):Promise<AuthenticatedRelayChannel>;
