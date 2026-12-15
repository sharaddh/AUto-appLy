import crypto from 'node:crypto';

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

/** Constant-time string equality (length-safe). */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** WAHA webhook HMAC: hex HMAC-SHA512 of the raw body with the shared secret. */
export function hmacSha512Hex(secret: string, rawBody: Buffer | string): string {
  return crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
}

export function randomSecret(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('hex');
}
