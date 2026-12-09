import type { Adapter, AdapterPayload } from "oidc-provider";
import type { Db } from "../db/index.js";

/** Stores the provider's sessions, codes, tokens and grants in Postgres. */
export const pgAdapter = (db: Db) =>
  class PgAdapter implements Adapter {
    constructor(private model: string) {}

    async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
      await db.query(
        `insert into oidc_store (model, id, payload, grant_id, uid, user_code, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (model, id) do update set payload = excluded.payload, grant_id = excluded.grant_id,
           uid = excluded.uid, user_code = excluded.user_code, expires_at = excluded.expires_at`,
        [
          this.model,
          id,
          JSON.stringify(payload),
          payload.grantId ?? null,
          payload.uid ?? null,
          payload.userCode ?? null,
          expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
        ],
      );
    }

    private async one(where: string, value: string) {
      const [row] = await db.query<{ payload: AdapterPayload; consumed_at: string | null }>(
        `select payload, consumed_at from oidc_store
         where model = $1 and ${where} = $2 and (expires_at is null or expires_at > now())`,
        [this.model, value],
      );
      if (!row) return undefined;
      return row.consumed_at ? { ...row.payload, consumed: true } : row.payload;
    }

    find(id: string) {
      return this.one("id", id);
    }
    findByUid(uid: string) {
      return this.one("uid", uid);
    }
    findByUserCode(userCode: string) {
      return this.one("user_code", userCode);
    }

    async consume(id: string) {
      await db.query("update oidc_store set consumed_at = now() where model = $1 and id = $2", [this.model, id]);
    }
    async destroy(id: string) {
      await db.query("delete from oidc_store where model = $1 and id = $2", [this.model, id]);
    }
    async revokeByGrantId(grantId: string) {
      await db.query("delete from oidc_store where grant_id = $1", [grantId]);
    }
  };
