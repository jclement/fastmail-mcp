import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Envelope encryption for Fastmail API tokens at rest.
 *
 * AES-256-GCM under the server MASTER_KEY (config.masterKey). Each secret gets a
 * fresh 12-byte nonce; the 16-byte GCM auth tag is stored alongside. The
 * plaintext token exists only transiently in memory at JMAP-request time — it is
 * never written to disk or logs. Losing MASTER_KEY makes every token
 * unrecoverable (by design: the server cannot read tokens without it).
 */
export interface SealedSecret {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
}

export function sealSecret(key: Buffer, plaintext: string): SealedSecret {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ciphertext, nonce, tag };
}

export function openSecret(key: Buffer, sealed: SealedSecret): string {
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.nonce);
  decipher.setAuthTag(sealed.tag);
  const plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}

/** Last 4 chars of a secret, for non-sensitive UI display ("…ab12"). */
export function secretLast4(secret: string): string {
  return secret.slice(-4);
}
