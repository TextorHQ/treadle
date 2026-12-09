import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { Db } from "../db/index.js";
import { looksSealed, type Sealer } from "../seal.js";

/**
 * A stored secret is sealed and kept as {"sealed": "v1.…"}. No plain secret has that shape:
 * a key is a JWK or a list, and a token is a bare string.
 */
const sealedForm = (v: unknown): string | undefined => {
  const s = (v as { sealed?: unknown } | null)?.sealed;
  return typeof v === "object" && v !== null && !Array.isArray(v) && looksSealed(s) ? s : undefined;
};

/** Reads a stored secret, or undefined. One kept in the clear by an older version is sealed in place. */
export async function readSecret<T>(db: Db, sealer: Sealer, name: string): Promise<T | undefined> {
  const context = `secret:${name}`;
  const [row] = await db.query<{ value: unknown }>("select value from secret where name = $1", [name]);
  if (!row) return undefined;
  const sealed = sealedForm(row.value);
  if (sealed) return JSON.parse(sealer.open(sealed, context)) as T;
  await db.query("update secret set value = $2 where name = $1 and value = $3::jsonb", [
    name,
    JSON.stringify({ sealed: sealer.seal(JSON.stringify(row.value), context) }),
    JSON.stringify(row.value),
  ]);
  return row.value as T;
}

/** Returns a stored secret, making and sealing it on first use. */
export async function secret<T>(db: Db, sealer: Sealer, name: string, make: () => T): Promise<T> {
  const have = await readSecret<T>(db, sealer, name);
  if (have !== undefined) return have;
  await db.query("insert into secret (name, value) values ($1, $2) on conflict (name) do nothing", [
    name,
    JSON.stringify({ sealed: sealer.seal(JSON.stringify(make()), `secret:${name}`) }),
  ]);
  return (await readSecret<T>(db, sealer, name))!;
}

const jwk = (type: "rsa" | "ec", alg: string) => () => {
  const { privateKey } =
    type === "rsa"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { ...privateKey.export({ format: "jwk" }), alg, use: "sig", kid: randomBytes(8).toString("base64url") };
};

/** RS256 first, as every relying party must accept it; ES256 second. */
export const signingKeys = async (db: Db, sealer: Sealer) => [
  await secret(db, sealer, "jwk.rs256", jwk("rsa", "RS256")),
  await secret(db, sealer, "jwk.es256", jwk("ec", "ES256")),
];

export const cookieKeys = (db: Db, sealer: Sealer) =>
  secret(db, sealer, "cookie.keys", () => [randomBytes(32).toString("base64url")]);
