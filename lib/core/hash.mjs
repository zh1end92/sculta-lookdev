import crypto from 'node:crypto';

/** Returns lowercase hexadecimal SHA-256 digest of a Buffer or Uint8Array. */
export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
