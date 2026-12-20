import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { NotConfiguredError } from "./errors";

/**
 * Encryption at rest for the Google tokens of unit 2.10 (a rep's permission
 * to send from their Gmail; docs/done/email.md rule 5).
 *
 * AES-256-GCM. The key is derived with HKDF-SHA256 from `AUTH_SECRET` (the
 * secret Auth.js already needs on every environment; docs/deployment.md), so
 * no new variable has to be set, and the database alone never holds a usable
 * token. Each value is bound to a context (the user's id) as additional
 * authenticated data: a value copied to another user's row doesn't decrypt.
 *
 * Changing `AUTH_SECRET` makes the stored tokens unreadable: every rep then
 * connects again the next time they send (they are told so), and their
 * sessions end anyway.
 *
 * Stored form: `v1.<iv>.<ciphertext>.<tag>`, each part base64url.
 */

type Env = Partial<Record<string, string | undefined>>;

const VERSION = "v1";
const SALT = "properlypr-crm";
const INFO = "gmail-token-v1";

export const TOKEN_KEY_MISSING_MESSAGE = "Sending from Gmail needs AUTH_SECRET on this server.";

/** A stored value that can't be read with this server's key (changed secret, tampering, another user's row). */
export class TokenDecryptError extends Error {
  constructor() {
    super("A stored Google token couldn't be read.");
    this.name = "TokenDecryptError";
  }
}

function keyFrom(env: Env): Buffer {
  const secret = env.AUTH_SECRET?.trim();
  if (!secret) throw new NotConfiguredError(TOKEN_KEY_MISSING_MESSAGE);
  return Buffer.from(hkdfSync("sha256", secret, SALT, INFO, 32));
}

export function encryptToken(plain: string, context: string, env: Env = process.env): string {
  const key = keyFrom(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), ciphertext.toString("base64url"), tag.toString("base64url")].join(".");
}

export function decryptToken(stored: string, context: string, env: Env = process.env): string {
  const key = keyFrom(env);
  const parts = stored.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) throw new TokenDecryptError();
  try {
    const [, iv, ciphertext, tag] = parts.map((p, i) => (i === 0 ? Buffer.alloc(0) : Buffer.from(p, "base64url")));
    if (iv.length !== 12 || tag.length !== 16) throw new TokenDecryptError();
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new TokenDecryptError();
  }
}
