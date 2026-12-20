// The envelope Strum and the collector share: gzip, then AES-256-GCM with the 16-byte tag after the ciphertext.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export function readKey(text) {
  const key = Buffer.from((text ?? '').trim(), 'base64');
  if (key.length !== 32) throw new Error('STRUM_KEY must be 32 bytes in base64.');
  return key;
}

export function seal(key, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(value))), cipher.final(), cipher.getAuthTag()]);
  return { v: 1, alg: 'A256GCM-gzip', iv: iv.toString('base64'), data: body.toString('base64') };
}

export function open(key, file) {
  const body = Buffer.from(file.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return JSON.parse(gunzipSync(Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])).toString('utf8'));
}
