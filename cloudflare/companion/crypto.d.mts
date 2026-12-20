export type CryptoBytes = ArrayBuffer | ArrayBufferView;
export type Direction = 'phone_to_desktop' | 'desktop_to_phone';
export type KeyUsage = 'deriveBits' | 'deriveKey' | 'encrypt' | 'decrypt';
export interface RelayCryptoKey {
 readonly type: 'secret'; readonly extractable: false;
 readonly algorithm: Readonly<{name: string; length?: number}>;
 readonly usages: readonly string[];
}
export interface HkdfParameters {name:'HKDF';hash:'SHA-256'|{name:'SHA-256'};salt:CryptoBytes;info:CryptoBytes;}
export interface GcmParameters {name:'AES-GCM';iv:CryptoBytes;additionalData:CryptoBytes;tagLength:128;}
export interface CryptoProvider {
 randomUUID():string;
 getRandomValues<T extends Uint8Array>(array:T):T;
 readonly subtle:{
  digest(algorithm:'SHA-256',data:CryptoBytes):Promise<ArrayBuffer>;
  importKey(format:'raw',data:CryptoBytes,algorithm:'HKDF',extractable:false,usages:readonly KeyUsage[]):Promise<RelayCryptoKey>;
  deriveBits(parameters:HkdfParameters,key:RelayCryptoKey,length:256):Promise<ArrayBuffer>;
  deriveKey(parameters:HkdfParameters,key:RelayCryptoKey,algorithm:{name:'AES-GCM';length:256},extractable:false,usages:readonly KeyUsage[]):Promise<RelayCryptoKey>;
  encrypt(parameters:GcmParameters,key:RelayCryptoKey,data:CryptoBytes):Promise<ArrayBuffer>;
  decrypt(parameters:GcmParameters,key:RelayCryptoKey,data:CryptoBytes):Promise<ArrayBuffer>;
 };
}
export interface DeviceDescriptor {roomId:string;deviceId:string;epoch:number;keyKind:'pair'|'device';secret:string;expiresAtMs?:number;}
export interface WebRemoteCredentials {key:RelayCryptoKey;routeToken:string;routeTokenHash:string;}
export interface WebRemoteDeviceDescriptor {roomId:string;deviceId:string;epoch:number;keyKind:'device';secret?:never;webCredentials:WebRemoteCredentials;}
export type EndpointDescriptor = DeviceDescriptor | WebRemoteDeviceDescriptor;
export interface OpaqueFrame {type:'opaque';v:1;roomId:string;deviceId:string;epoch:number;direction:Direction;sequence:number;frameId:string;requestId:string;nonce:string;ciphertext:string;}
export interface Fragment {kind:'fragment';messageId:string;index:number;count:number;totalBytes:number;digest:string;data:string;}
export const MAX_PACKET_BYTES:number, CHUNK_BYTES:number;
export function id(value:unknown):value is string;
export function b64(bytes:Uint8Array):string;
export function unb64(value:string):Uint8Array;
export function validateCryptoProvider(provider:CryptoProvider):CryptoProvider;
export function hash(bytes:CryptoBytes,provider?:CryptoProvider):Promise<string>;
export function tokenHash(token:string,provider?:CryptoProvider):Promise<string>;
export function deriveCredentials(descriptor:EndpointDescriptor,provider?:CryptoProvider):Promise<WebRemoteCredentials>;
export function aad(frame:OpaqueFrame):Uint8Array;
export function seal(descriptor:EndpointDescriptor,sequence:number,direction:Direction,requestId:string,payload:unknown,provider?:CryptoProvider):Promise<OpaqueFrame>;
export function open(descriptor:EndpointDescriptor,frame:OpaqueFrame,provider?:CryptoProvider):Promise<unknown>;
export function fragment(packet:unknown,provider?:CryptoProvider):Promise<Fragment[]>;
export class Reassembler {
 constructor(options?:{maxBytes?:number;now?:()=>number;cryptoProvider?:CryptoProvider});
 readonly bytes:number; clear():void;
 accept<T=unknown>(fragment:Fragment,scope?:string):Promise<T|null>;
}
