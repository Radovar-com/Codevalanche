import type {CryptoProvider,EndpointDescriptor,Direction} from './crypto.mjs';
export interface RelayRequest {requestId:string;method:'GET'|'POST';path:string;deviceHeaders:Readonly<Record<string,string>>;bodyBase64:string;timeoutMs?:number;}
export interface RelayResponse {requestId:string;status:number;contentType:string|null;responseHeaders:Readonly<Record<string,string>>;bodyBase64:string;}
export interface ReplayStore {
 load(roomId:string,deviceId:string,epoch:number,direction:Direction):number|Promise<number>;
 save(roomId:string,deviceId:string,epoch:number,direction:Direction,sequence:number):void|Promise<void>;
}
export interface RelaySocket extends EventTarget {readonly readyState:number;send(data:string):void;close():void;}
export interface TransportOptions {
 enabled?:boolean;url:string;roomId:string;cryptoProvider?:CryptoProvider;
 replayStore:ReplayStore;WebSocketImpl?:new(url:string)=>RelaySocket;
 device?:EndpointDescriptor;hostToken?:string;
 getDevices?:()=>readonly EndpointDescriptor[]|Promise<readonly EndpointDescriptor[]>;
 onResponse?:(response:RelayResponse)=>void;
}
export interface RelayChannel {
 send(packet:RelayRequest|RelayResponse,options?:{signal?:AbortSignal}):Promise<void>;
 cancel(requestId:string):Promise<void>;
 close():void;revokeDevice(deviceId:string):Promise<void>;refreshDevices():Promise<void>;
}
export class CompanionEncryptedTransport {
 constructor(options:TransportOptions);
 readonly cryptoProvider:CryptoProvider;readonly options:TransportOptions;
 enabled:boolean;
 connect(callbacks?:{signal?:AbortSignal;onRequest?:(request:RelayRequest)=>void;onCancel?:(requestId:string)=>void;onClose?:()=>void;onResponse?:(response:RelayResponse)=>void}):Promise<RelayChannel>;
}
