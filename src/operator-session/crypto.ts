/** Private fixture-only encrypted envelopes; no environment secrets or raw logs.
 * New values use the active key, old envelopes require explicit old key IDs.
 * Keys are never stored in Data. Retirement waits for all retained flow/session
 * TTLs and cleanup; actual KMS/rotation and key custody are activation gates. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
export type FixtureEnvelope = {key_id:string;iv:Buffer;tag:Buffer;ciphertext:Buffer};
export type FixtureKey = {keyId:string;key:Uint8Array};
export const sessionRef = () => randomBytes(32).toString('base64url');
export const sha256 = (value:string) => createHash('sha256').update(value,'utf8').digest('hex');
const safeKey = /^fixture-[A-Za-z0-9_-]{1,55}$/;
const error = () => new Error('Operator session cryptographic material unavailable');
export function createFixtureSessionCipher(keys:readonly FixtureKey[],activeKeyId:string){
 const ring = new Map<string,Buffer>();
 for(const k of keys){
  if(!safeKey.test(k.keyId)||!(k.key instanceof Uint8Array)||k.key.length!==32||ring.has(k.keyId))throw error();
  const key=Buffer.from(k.key);
  if(key.every(v=>v===0)||[...ring.values()].some(v=>v.equals(key)))throw error();
  ring.set(k.keyId,key);
 }
 const active=ring.get(activeKeyId);
 if(!active||ring.size>8)throw error();
 const aad=(keyId:string,parts:readonly (string|number)[])=>Buffer.from(JSON.stringify(['aion.operator.session.v1',keyId,...parts]),'utf8');
 return {
  seal(plaintext:string,parts:readonly (string|number)[],maxBytes:number):FixtureEnvelope{
   try{
    const bytes=Buffer.from(plaintext,'utf8');if(bytes.length<1||bytes.length>maxBytes)throw error();
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',active,iv,{authTagLength:16});cipher.setAAD(aad(activeKeyId,parts));
    try{const ciphertext=Buffer.concat([cipher.update(bytes),cipher.final()]);return {key_id:activeKeyId,iv,tag:cipher.getAuthTag(),ciphertext};}finally{bytes.fill(0);}
   }catch{throw error();}
  },
  open(envelope:FixtureEnvelope,parts:readonly (string|number)[],maxBytes:number):string{
   try{
    const k=ring.get(envelope.key_id);
    if(!k||!Buffer.isBuffer(envelope.iv)||envelope.iv.length!==12||!Buffer.isBuffer(envelope.tag)||envelope.tag.length!==16||!Buffer.isBuffer(envelope.ciphertext)||envelope.ciphertext.length<1||envelope.ciphertext.length>maxBytes)throw error();
    const d=createDecipheriv('aes-256-gcm',k,envelope.iv,{authTagLength:16});d.setAAD(aad(envelope.key_id,parts));d.setAuthTag(envelope.tag);
    const first=d.update(envelope.ciphertext);let last:Buffer|undefined;
    try{last=d.final();const bytes=Buffer.concat([first,last]);try{return bytes.toString('utf8');}finally{bytes.fill(0);}}finally{first.fill(0);last?.fill(0);}
   }catch{throw error();}
  },
 };
}
