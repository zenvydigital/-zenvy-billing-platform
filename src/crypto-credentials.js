'use strict';

/**
 * Credential encryption (Pass 7 self-service, workstream B.8).
 *
 * Clinic vendor credentials saved through the self-service flow are
 * encrypted with AES-256-GCM before they touch the database, and are
 * only ever decrypted server-side when the clinic tests its own
 * connection. The key comes from the environment — never from code,
 * never from the database, never from a request:
 *
 *   CREDENTIALS_ENCRYPTION_KEY — 32 random bytes, as 64 hex characters.
 *   Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 *
 * Fail closed: if the key is missing or not exactly 32 bytes of hex,
 * every encrypt/decrypt call throws and the route answers 503
 * ("credential encryption is not configured"). Credentials are NEVER
 * stored in plaintext as a fallback.
 *
 * Blob format (single TEXT column value):
 *   enc:v1:<iv hex>:<auth tag hex>:<ciphertext hex>
 * The random 12-byte IV is fresh for every encryption, so the same
 * plaintext encrypts differently each time.
 */

const crypto = require('node:crypto');

const PREFIX = 'enc:v1:';

/** The 32-byte key, or throws when it is missing/invalid (fail closed). */
function getEncryptionKey() {
  const hex = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex.trim())) {
    throw new Error('credential encryption is not configured');
  }
  return Buffer.from(hex.trim(), 'hex');
}

/** True when a usable key is configured (never throws). */
function isEncryptionConfigured() {
  try {
    getEncryptionKey();
    return true;
  } catch {
    return false;
  }
}

/** Encrypt a UTF-8 string. Throws when the key is not configured. */
function encryptCredential(plaintext) {
  if (typeof plaintext !== 'string') throw new Error('credential must be a string');
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

/** Decrypt a blob produced by encryptCredential. Throws on bad input. */
function decryptCredential(blob) {
  if (typeof blob !== 'string' || !blob.startsWith(PREFIX)) {
    throw new Error('credential is not in the expected encrypted format');
  }
  const parts = blob.slice(PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('credential is not in the expected encrypted format');
  const [ivHex, tagHex, dataHex] = parts;
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

module.exports = { getEncryptionKey, isEncryptionConfigured, encryptCredential, decryptCredential };
