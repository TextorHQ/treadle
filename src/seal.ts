import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const b64 = (b: Buffer) => b.toString("base64url");

/**
 * Seals a value with a key that does not live in the database, so a copy of the database
 * does not hand over what is sealed. The context is bound in: a sealed value will not open
 * under another context, so it cannot be moved to another row.
 * Text form: v1.<iv>.<ciphertext>.<tag>, each part base64url.
 */
export class Sealer {
  private key: Buffer;

  constructor(key: string) {
    this.key = Buffer.from(key.trim(), "base64url");
    if (this.key.length !== 32)
      throw new Error("TREADLE_KEY must be 32 random bytes, written in base64url (43 characters)");
  }

  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(context));
    const text = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return `v1.${b64(iv)}.${b64(text)}.${b64(c.getAuthTag())}`;
  }

  open(sealed: string, context: string): string {
    const [version, iv, text, tag, ...extra] = sealed.split(".");
    if (version !== "v1" || !iv || text === undefined || !tag || extra.length)
      throw new Error("a sealed value is not in the form Treadle writes");
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
      d.setAAD(Buffer.from(context));
      d.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([d.update(Buffer.from(text, "base64url")), d.final()]).toString("utf8");
    } catch {
      throw new Error("a sealed value would not open: the key is wrong, or the value belongs somewhere else");
    }
  }
}

/** Sealed values start with this, which no plain token or key written by Treadle does. */
export const looksSealed = (s: unknown): s is string => typeof s === "string" && /^v1\.[\w-]+\.[\w-]*\.[\w-]+$/.test(s);

/**
 * The key from TREADLE_KEY, or else from `treadle.key` in the data folder,
 * which is made on first start with mode 0600.
 */
export function loadSealer(opts: { key?: string; dataDir: string }): Sealer {
  if (opts.key) return new Sealer(opts.key);
  const file = join(opts.dataDir, "treadle.key");
  if (!existsSync(file)) {
    mkdirSync(opts.dataDir, { recursive: true });
    writeFileSync(file, b64(randomBytes(32)), { mode: 0o600, flag: "wx" });
  }
  return new Sealer(readFileSync(file, "utf8"));
}
