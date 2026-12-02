'use strict';

/**
 * Generate a fresh VAPID keypair for Web Push (Pass 12, catalog #54).
 *
 * Uses Node's built-in crypto only — no dependency. Prints a P-256
 * keypair in the URL-safe base64 format web-push expects:
 *   VAPID_PUBLIC_KEY  — 65-byte uncompressed public key
 *   VAPID_PRIVATE_KEY — 32-byte private key
 *
 * Usage:  node scripts/generate-vapid.js
 *
 * The script only PRINTS the keys — it never stores them anywhere.
 * Copy them into .env (local) / Vercel environment variables
 * (production). NEVER commit a real keypair into the repo, and
 * never share the private key — anyone with it can send push
 * notifications as Zenvy.
 */

const crypto = require('crypto');

function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function main() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const publicKey = base64url(ecdh.getPublicKey());
  const privateKey = base64url(ecdh.getPrivateKey());
  console.log('VAPID_PUBLIC_KEY=' + publicKey);
  console.log('VAPID_PRIVATE_KEY=' + privateKey);
  console.log('');
  console.log('Copy both lines into .env (local) and into Vercel → Settings → Environment Variables (production).');
  console.log('Never commit these values. To rotate, generate a new pair and update both places —');
  console.log('old subscriptions keep working only after devices re-subscribe with the new public key.');
}

main();
