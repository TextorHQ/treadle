import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { Db } from "../db/index.js";

/** Returns a stored secret, making and storing it on first use. */
export async function secret<T>(db: Db, name: string, make: () => T): Promise<T> {
  await db.query("insert into secret (name, value) values ($1, $2) on conflict (name) do nothing", [
    name,
    JSON.stringify(make()),
  ]);
  const [row] = await db.query<{ value: T }>("select value from secret where name = $1", [name]);
  return row!.value;
}

const jwk = (type: "rsa" | "ec", alg: string) => () => {
  const { privateKey } =
    type === "rsa"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { ...privateKey.export({ format: "jwk" }), alg, use: "sig", kid: randomBytes(8).toString("base64url") };
};

/** RS256 first, as every relying party must accept it; ES256 second. */
export const signingKeys = async (db: Db) => [
  await secret(db, "jwk.rs256", jwk("rsa", "RS256")),
  await secret(db, "jwk.es256", jwk("ec", "ES256")),
];

export const cookieKeys = (db: Db) =>
  secret(db, "cookie.keys", () => [randomBytes(32).toString("base64url")]);
