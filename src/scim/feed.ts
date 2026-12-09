import { randomUUID } from "node:crypto";
import type { Db } from "../db/index.js";
import type { Actor } from "../directory.js";
import type { Sealer } from "../seal.js";

const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Product {
  id: string;
  org_id: string;
  scim_url: string;
  scim_token_sealed: string;
}

export interface ProductStatus {
  id: string;
  name: string;
  scim_url: string;
  created_at: string;
  last_push: string | null;
  waiting: number;
  last_error: string | null;
  people: number;
  roles: number;
}

interface Job {
  id: string;
  product_id: string;
  kind: "person" | "role";
  subject_id: string;
  attempts: number;
}

/** Seconds to wait before the next try: 5, 10, 20 … up to an hour. */
export const backoff = (attempts: number) => Math.min(5 * 2 ** attempts, 3600);

/**
 * Pushes who holds which role to each product's SCIM server, as docs/contract.md describes.
 * Every push sends the whole current state of one person or role, so a retry or a repeat is harmless.
 */
export class ScimFeed {
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private db: Db,
    private sealer: Sealer,
    private fetcher: typeof fetch = fetch,
  ) {}

  private tokenContext = (productId: string) => `product:${productId}:scim_token`;

  /** Seals any token a product still holds in the clear, from before tokens were sealed. Safe to repeat. */
  async sealPlainTokens() {
    const rows = await this.db.query<{ id: string; scim_token: string }>(
      "select id, scim_token from product where scim_token is not null",
    );
    for (const r of rows)
      await this.db.query(
        "update product set scim_token_sealed = $2, scim_token = null where id = $1 and scim_token = $3",
        [r.id, this.sealer.seal(r.scim_token, this.tokenContext(r.id)), r.scim_token],
      );
  }

  /** Connects a product's SCIM server to an organization and queues every person and role for it. */
  async addProduct(orgId: string, p: { name: string; scimUrl: string; scimToken: string }, actor: Actor) {
    const id = randomUUID();
    return this.db.tx(async (q) => {
      const [row] = await q.query<{ id: string }>(
        "insert into product (id, org_id, name, scim_url, scim_token_sealed) values ($1, $2, $3, $4, $5) returning id",
        [id, orgId, p.name, p.scimUrl.replace(/\/+$/, ""), this.sealer.seal(p.scimToken, this.tokenContext(id))],
      );
      await q.query(
        "insert into audit (org_id, actor, action, subject, detail) values ($1, $2, 'product.add', $3, $4)",
        [orgId, actor, row!.id, JSON.stringify({ name: p.name, scim_url: p.scimUrl })],
      );
      await q.query(
        `insert into scim_job (product_id, kind, subject_id)
         select $1, 'role', id from role where org_id = $2 and deleted_at is null`,
        [row!.id, orgId],
      );
      // Every active person too, role or no role: the product must know each of them.
      await q.query(
        `insert into scim_job (product_id, kind, subject_id)
         select $1, 'person', id from person where org_id = $2 and active`,
        [row!.id, orgId],
      );
      return row!.id;
    });
  }

  /** Queues every person and role of every product, so any drift on a product's side is put right. */
  async reconcile() {
    await this.db.query(
      `insert into scim_job (product_id, kind, subject_id)
       select p.id, 'role', r.id from product p join role r on r.org_id = p.org_id
       union all
       select p.id, 'person', x.id from product p join person x on x.org_id = p.org_id
       on conflict (product_id, kind, subject_id) where done_at is null do nothing`,
    );
  }

  /** Pushes every job that is due. Returns how many got through. */
  async runDue(limit = 50) {
    const jobs = await this.db.query<Job>(
      `select id, product_id, kind, subject_id, attempts from scim_job
       where done_at is null and next_at <= now() order by id limit $1`,
      [limit],
    );
    let done = 0;
    for (const job of jobs) {
      try {
        const [product] = await this.db.query<Product>(
          "select id, org_id, scim_url, scim_token_sealed from product where id = $1",
          [job.product_id],
        );
        if (product) await (job.kind === "role" ? this.pushRole(product, job.subject_id) : this.pushPerson(product, job.subject_id));
        await this.db.query("update scim_job set done_at = now(), last_error = null where id = $1", [job.id]);
        done++;
      } catch (err) {
        await this.db.query(
          `update scim_job set attempts = attempts + 1, last_error = $2,
             next_at = now() + make_interval(secs => $3) where id = $1`,
          [job.id, String(err instanceof Error ? err.message : err), backoff(job.attempts)],
        );
      }
    }
    return done;
  }

  products(orgId: string) {
    return this.db.query<ProductStatus>(
      `select p.id, p.name, p.scim_url, p.created_at,
         (select max(done_at) from scim_job j where j.product_id = p.id) as last_push,
         (select count(*)::int from scim_job j where j.product_id = p.id and j.done_at is null) as waiting,
         (select last_error from scim_job j where j.product_id = p.id and j.done_at is null and last_error is not null
            order by j.id desc limit 1) as last_error,
         (select count(*)::int from scim_link l where l.product_id = p.id and l.kind = 'person') as people,
         (select count(*)::int from scim_link l where l.product_id = p.id and l.kind = 'role') as roles
       from product p where p.org_id = $1 order by lower(p.name)`,
      [orgId],
    );
  }

  /** For each product, whether this person's or role's last change has got through. */
  async subjectStatus(orgId: string, subjectId: string) {
    return this.db.query<{ product: string; waiting: boolean; last_error: string | null; reached: string | null }>(
      `select p.name as product,
         exists (select 1 from scim_job j where j.product_id = p.id and j.subject_id = $2 and j.done_at is null) as waiting,
         (select last_error from scim_job j where j.product_id = p.id and j.subject_id = $2 and j.done_at is null limit 1) as last_error,
         (select max(done_at) from scim_job j where j.product_id = p.id and j.subject_id = $2) as reached
       from product p where p.org_id = $1 order by lower(p.name)`,
      [orgId, subjectId],
    );
  }

  /** Swaps the token Treadle sends to a product, and tries every waiting push again now. */
  async replaceToken(orgId: string, productId: string, token: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const rows = await q.query("update product set scim_token_sealed = $3, scim_token = null where id = $2 and org_id = $1 returning 1", [
        orgId,
        productId,
        this.sealer.seal(token, this.tokenContext(productId)),
      ]);
      if (!rows.length) throw new Error("no such product");
      await q.query("update scim_job set next_at = now() where product_id = $1 and done_at is null", [productId]);
      await q.query(
        "insert into audit (org_id, actor, action, subject, detail) values ($1, $2, 'product.token', $3, '{}')",
        [orgId, actor, productId],
      );
    });
  }

  /** Sends every role to one product again, which puts right anything that drifted there. */
  async resend(orgId: string, productId: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const rows = await q.query(
        `insert into scim_job (product_id, kind, subject_id)
         select p.id, 'role', r.id from product p join role r on r.org_id = p.org_id
         where p.id = $2 and p.org_id = $1
         on conflict (product_id, kind, subject_id) where done_at is null do update set next_at = now() returning 1`,
        [orgId, productId],
      );
      if (!rows.length) return;
      await q.query(
        "insert into audit (org_id, actor, action, subject, detail) values ($1, $2, 'product.resend', $3, '{}')",
        [orgId, actor, productId],
      );
    });
  }

  /** Pushes that have not got through yet, for an organization's admins to see. */
  pending(orgId: string) {
    return this.db.query<{ product: string; kind: string; subject_id: string; attempts: number; last_error: string | null }>(
      `select p.name as product, j.kind, j.subject_id, j.attempts, j.last_error
       from scim_job j join product p on p.id = j.product_id
       where p.org_id = $1 and j.done_at is null order by j.id`,
      [orgId],
    );
  }

  /** Runs due pushes every second and a full check every six hours. */
  start() {
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.runDue();
      } catch (err) {
        console.error("scim feed:", err);
      } finally {
        this.running = false;
      }
    };
    this.timers.push(setInterval(tick, 1000), setInterval(() => void this.reconcile().catch(console.error), 6 * 3600 * 1000));
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private async pushRole(p: Product, roleId: string): Promise<void> {
    const [role] = await this.db.query<{ label: string; deleted_at: string | null }>(
      "select label, deleted_at from role where id = $1",
      [roleId],
    );
    const link = await this.link(p.id, "role", roleId);
    if (!role || role.deleted_at) {
      if (link) await this.call(p, "DELETE", `/Groups/${link}`, undefined, [404]);
      await this.unlink(p.id, "role", roleId);
      return;
    }
    const holders = await this.db.query<{ person_id: string }>(
      `select h.person_id from role_holder h join person x on x.id = h.person_id
       where h.role_id = $1 and x.active order by h.person_id`,
      [roleId],
    );
    const members = [];
    for (const h of holders) members.push({ value: await this.ensureUser(p, h.person_id) });

    if (link) {
      const res = await this.call(
        p,
        "PATCH",
        `/Groups/${link}`,
        {
          schemas: [PATCH],
          Operations: [
            { op: "replace", path: "displayName", value: role.label },
            { op: "replace", path: "members", value: members },
          ],
        },
        [404],
      );
      if (res.status !== 404) return;
      await this.unlink(p.id, "role", roleId);
    }
    const found = await this.findByExternalId(p, "Groups", roleId);
    if (found) {
      await this.setLink(p.id, "role", roleId, found);
      return this.pushRole(p, roleId);
    }
    const created = await this.call(p, "POST", "/Groups", {
      schemas: [GROUP],
      externalId: roleId,
      displayName: role.label,
      members,
    });
    await this.setLink(p.id, "role", roleId, String(created.body.id));
  }

  private async pushPerson(p: Product, personId: string) {
    const link = await this.link(p.id, "person", personId);
    const [person] = await this.db.query<{ email: string; name: string | null; active: boolean }>(
      "select email, name, active from person where id = $1",
      [personId],
    );
    if (!link) {
      if (person?.active) await this.ensureUser(p, personId);
      return;
    }
    if (!person) {
      await this.call(p, "DELETE", `/Users/${link}`, undefined, [404]);
      await this.unlink(p.id, "person", personId);
      return;
    }
    const res = await this.call(
      p,
      "PATCH",
      `/Users/${link}`,
      {
        schemas: [PATCH],
        Operations: [{ op: "replace", value: { active: person.active, userName: person.email } }],
      },
      [404],
    );
    if (res.status === 404) await this.unlink(p.id, "person", personId);
  }

  /** The product's SCIM id for a person, creating the user there first if needed. */
  private async ensureUser(p: Product, personId: string): Promise<string> {
    const link = await this.link(p.id, "person", personId);
    if (link) return link;
    const found = await this.findByExternalId(p, "Users", personId);
    if (found) {
      await this.setLink(p.id, "person", personId, found);
      return found;
    }
    const [person] = await this.db.query<{ email: string; name: string | null }>(
      "select email, name from person where id = $1",
      [personId],
    );
    if (!person) throw new Error(`person ${personId} is gone`);
    const created = await this.call(p, "POST", "/Users", {
      schemas: [USER],
      externalId: personId,
      userName: person.email,
      active: true,
      emails: [{ value: person.email, primary: true }],
      ...(person.name ? { displayName: person.name } : {}),
    });
    const id = String(created.body.id);
    await this.setLink(p.id, "person", personId, id);
    return id;
  }

  private async findByExternalId(p: Product, resource: "Users" | "Groups", externalId: string) {
    const filter = encodeURIComponent(`externalId eq "${externalId}"`);
    const res = await this.call(p, "GET", `/${resource}?filter=${filter}`);
    const hit = (res.body.Resources as { id: string }[] | undefined)?.[0];
    return hit ? String(hit.id) : undefined;
  }

  /** Opens the token just before use. If it will not open, nothing is sent. */
  private token(p: Product) {
    try {
      return this.sealer.open(p.scim_token_sealed, this.tokenContext(p.id));
    } catch (err) {
      throw new Error(`the SCIM token will not open, so nothing was sent: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async call(p: Product, method: string, path: string, body?: object, allow: number[] = []) {
    const res = await this.fetcher(`${p.scim_url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token(p)}`,
        accept: "application/scim+json",
        ...(body ? { "content-type": "application/scim+json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok && !allow.includes(res.status))
      throw new ScimError(res.status, `${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
  }

  private async link(productId: string, kind: string, localId: string) {
    const [row] = await this.db.query<{ remote_id: string }>(
      "select remote_id from scim_link where product_id = $1 and kind = $2 and local_id = $3",
      [productId, kind, localId],
    );
    return row?.remote_id;
  }
  private setLink(productId: string, kind: string, localId: string, remoteId: string) {
    return this.db.query(
      `insert into scim_link (product_id, kind, local_id, remote_id) values ($1, $2, $3, $4)
       on conflict (product_id, kind, local_id) do update set remote_id = excluded.remote_id`,
      [productId, kind, localId, remoteId],
    );
  }
  private unlink(productId: string, kind: string, localId: string) {
    return this.db.query("delete from scim_link where product_id = $1 and kind = $2 and local_id = $3", [
      productId,
      kind,
      localId,
    ]);
  }
}
