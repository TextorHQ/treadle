import { randomBytes } from "node:crypto";
import type { Db, Queryable } from "./db/index.js";

export interface Org {
  id: string;
  name: string;
}

export interface Person {
  id: string;
  org_id: string;
  email: string;
  name: string | null;
  active: boolean;
}

export interface Role {
  id: string;
  org_id: string;
  label: string;
  source: "local" | "directory";
}

export interface PersonRow extends Person {
  created_at: string;
  last_sign_in_at: string | null;
  roles: string[];
}

export interface RoleRow extends Role {
  admins: boolean;
  operators: boolean;
  directory_id: string | null;
  directory_group_id: string | null;
  holders: number;
}

/** Active and signed in, added but never signed in, or deactivated. */
export const personState = (p: { active: boolean; last_sign_in_at: string | null }) =>
  !p.active ? "Deactivated" : p.last_sign_in_at ? "Active" : "Invited";

/** What a sign-in upstream (WorkOS, email) says about the person. */
export interface SignIn {
  orgId: string;
  email: string;
  idpSubject: string;
  name?: string;
  /** How they proved it, for the audit log. */
  via?: "company" | "email";
}

export class Refused extends Error {}

export interface AuditEntry {
  at: string;
  actor: string;
  action: string;
  subject: string;
  detail: Record<string, unknown>;
}

export interface AuditFilter {
  newestFirst?: boolean;
  limit?: number;
  /** Exactly this actor. */
  actor?: string;
  /** Actors that start with this, such as "directory:". */
  actorPrefix?: string;
  /** Actions that start with this, such as "role." */
  action?: string;
  /** Changes to this person or role, or about this person. */
  about?: string;
  since?: Date;
  before?: Date;
  hideSignIns?: boolean;
}

/** The DNS lookup domain checks use. Tests pass their own. */
export type TxtLookup = (name: string) => Promise<string[][]>;

/** Who made a change, as shown in the audit log: a person id, "directory:<id>" or "system". */
export type Actor = string;

const audit = (q: Queryable, orgId: string, actor: Actor, action: string, subject: string, detail: object = {}) =>
  q.query("insert into audit (org_id, actor, action, subject, detail) values ($1, $2, $3, $4, $5)", [
    orgId,
    actor,
    action,
    subject,
    JSON.stringify(detail),
  ]);

/** Queues a push of this person or role to every product of the organization, in the caller's transaction. */
const enqueue = (q: Queryable, orgId: string, kind: "person" | "role", id: string) =>
  q.query(
    `insert into scim_job (product_id, kind, subject_id) select id, $2, $3 from product where org_id = $1
     on conflict (product_id, kind, subject_id) where done_at is null do update set next_at = now()`,
    [orgId, kind, id],
  );

/** Queues a back-channel logout of this person to every product that asked for one, in the caller's transaction. */
const queueLogouts = (q: Queryable, clientIds: string[], personId: string) =>
  q.query(
    `insert into logout_job (client_id, person_id) select unnest($1::text[]), $2
     on conflict (client_id, person_id) where done_at is null do update set next_at = now(), attempts = 0, created_at = now()`,
    [clientIds, personId],
  );

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

/** Organizations, people and roles. Every change writes an audit row in the same transaction. */
export class Directory {
  /** `logoutClients` are the ids of the products that gave a `backchannel_logout_uri`. */
  constructor(
    private db: Db,
    private logoutClients: string[] = [],
  ) {}

  /**
   * Makes an organization with its Admins role. The first one made this way on an empty Treadle,
   * or any made with `home`, is the home organization and gets an Operators role too.
   */
  async createOrg(name: string, actor: Actor, opts: { home?: boolean } = {}): Promise<Org> {
    return this.db.tx(async (q) => {
      if (opts.home && (await q.query("select 1 from org where home")).length)
        throw new Refused("this Treadle already has a home organization");
      const [org] = await q.query<Org>("insert into org (name, home) values ($1, $2) returning id, name", [
        name,
        Boolean(opts.home),
      ]);
      await audit(q, org!.id, actor, "org.create", org!.id, { name });
      if (opts.home) {
        const [ops] = await q.query<{ id: string }>(
          "insert into role (org_id, label, source, operators) values ($1, 'Operators', 'local', true) returning id",
          [org!.id],
        );
        await audit(q, org!.id, actor, "role.create", ops!.id, { label: "Operators" });
        await enqueue(q, org!.id, "role", ops!.id);
      }
      const [admins] = await q.query<{ id: string }>(
        "insert into role (org_id, label, source, admins) values ($1, 'Admins', 'local', true) returning id",
        [org!.id],
      );
      await audit(q, org!.id, actor, "role.create", admins!.id, { label: "Admins" });
      await enqueue(q, org!.id, "role", admins!.id);
      return org!;
    });
  }

  async verifyDomain(orgId: string, domain: string, actor: Actor) {
    const d = domain.toLowerCase();
    await this.db.tx(async (q) => {
      await q.query(
        `insert into org_domain (org_id, domain, verified_at) values ($1, $2, now())
         on conflict (domain) do update set verified_at = now() where org_domain.org_id = excluded.org_id`,
        [orgId, d],
      );
      const [row] = await q.query<{ org_id: string }>("select org_id from org_domain where domain = $1", [d]);
      if (row?.org_id !== orgId) throw new Refused(`${d} belongs to another organization`);
      await audit(q, orgId, actor, "domain.verify", d);
    });
  }

  /** Links the WorkOS organization that holds this organization's company sign-in. */
  async linkWorkos(orgId: string, workosOrgId: string, actor: Actor) {
    await this.db.tx(async (q) => {
      await q.query("update org set workos_org_id = $2 where id = $1", [orgId, workosOrgId]);
      await audit(q, orgId, actor, "org.link_workos", orgId, { workos_org_id: workosOrgId });
    });
  }

  async org(orgId: string) {
    const [o] = await this.db.query<{ id: string; name: string; workos_org_id: string | null; created_at: string }>(
      "select id, name, workos_org_id, created_at from org where id = $1",
      [orgId],
    );
    return o;
  }

  /** True when the address sits on a domain this organization has verified. */
  async emailVerified(orgId: string, email: string) {
    const rows = await this.db.query(
      "select 1 from org_domain where org_id = $1 and domain = $2 and verified_at is not null",
      [orgId, domainOf(email)],
    );
    return rows.length > 0;
  }

  /**
   * The person a sign-in belongs to. Matches on the provider's id first, then on a verified email.
   * A new person is added only when their email is on a verified domain of the organization.
   * A deactivated person is refused.
   */
  async signIn(s: SignIn): Promise<Person> {
    const verified = await this.emailVerified(s.orgId, s.email);
    return this.db.tx(async (q) => {
      const cols = "id, org_id, email, name, active";
      let [p] = await q.query<Person>(`select ${cols} from person where org_id = $1 and idp_subject = $2`, [
        s.orgId,
        s.idpSubject,
      ]);
      if (!p && verified) {
        [p] = await q.query<Person>(
          `update person set idp_subject = $3 where org_id = $1 and lower(email) = lower($2) and idp_subject is null
           returning ${cols}`,
          [s.orgId, s.email, s.idpSubject],
        );
      }
      if (!p) {
        if (!verified) throw new Refused("this email is not on a domain the organization has verified");
        const taken = await q.query("select 1 from person where org_id = $1 and lower(email) = lower($2)", [
          s.orgId,
          s.email,
        ]);
        if (taken.length) throw new Refused("this email already belongs to a different sign-in");
        [p] = await q.query<Person>(
          `insert into person (org_id, email, name, idp_subject) values ($1, $2, $3, $4) returning ${cols}`,
          [s.orgId, s.email, s.name ?? null, s.idpSubject],
        );
        await audit(q, s.orgId, "system", "person.create", p!.id, { email: s.email, via: "sign-in" });
        await enqueue(q, s.orgId, "person", p!.id);
      }
      if (!p!.active) throw new Refused("this person has been deactivated");
      await q.query("update person set last_sign_in_at = now() where id = $1", [p!.id]);
      await audit(q, s.orgId, p!.id, "person.sign_in", p!.id, s.via ? { via: s.via } : {});
      return p!;
    });
  }

  async person(id: string) {
    const [p] = await this.db.query<Omit<PersonRow, "roles"> & { org_name: string; idp_subject: string | null }>(
      `select p.id, p.org_id, p.email, p.name, p.active, p.created_at, p.last_sign_in_at, p.idp_subject, o.name as org_name
       from person p join org o on o.id = p.org_id where p.id = $1`,
      [id],
    );
    return p;
  }

  /** Deactivates a person: they hold no role and cannot sign in. */
  async deactivate(personId: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const [p] = await q.query<{ org_id: string }>(
        "update person set active = false where id = $1 returning org_id",
        [personId],
      );
      if (!p) throw new Refused("no such person");
      const kept = await q.query<{ id: string }>(
        "select id from role where org_id = $1 and (admins or operators) and deleted_at is null",
        [p.org_id],
      );
      for (const r of kept) await this.keepAnAdmin(q, r.id, personId, actor);
      const held = await q.query<{ role_id: string }>(
        "delete from role_holder where person_id = $1 returning role_id",
        [personId],
      );
      // Their sessions, grants and tokens go too, so no product keeps them signed in.
      await q.query("delete from oidc_store where payload->>'accountId' = $1", [personId]);
      await queueLogouts(q, this.logoutClients, personId);
      await audit(q, p.org_id, actor, "person.deactivate", personId);
      await enqueue(q, p.org_id, "person", personId);
      for (const { role_id } of held) await enqueue(q, p.org_id, "role", role_id);
    });
  }

  async createRole(
    orgId: string,
    label: string,
    actor: Actor,
    directory?: { directoryId: string; groupId: string },
  ): Promise<Role> {
    return this.db.tx(async (q) => {
      const [r] = await q.query<Role>(
        `insert into role (org_id, label, source, directory_group_id, directory_id) values ($1, $2, $3, $4, $5)
         returning id, org_id, label, source`,
        [orgId, label, directory ? "directory" : "local", directory?.groupId ?? null, directory?.directoryId ?? null],
      );
      await audit(q, orgId, actor, "role.create", r!.id, { label });
      await enqueue(q, orgId, "role", r!.id);
      return r!;
    });
  }

  async renameRole(roleId: string, label: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const r = await this.liveRole(q, roleId);
      await q.query("update role set label = $2 where id = $1", [roleId, label]);
      await audit(q, r.org_id, actor, "role.rename", roleId, { from: r.label, to: label });
      await enqueue(q, r.org_id, "role", roleId);
    });
  }

  /** Deletes a role: it holds nobody, and its row stays so nothing reuses it. */
  async deleteRole(roleId: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const r = await this.liveRole(q, roleId);
      if (r.admins) throw new Refused("the Admins role cannot be deleted");
      if (r.operators) throw new Refused("the Operators role cannot be deleted");
      await q.query("delete from role_holder where role_id = $1", [roleId]);
      await q.query("update role set deleted_at = now() where id = $1", [roleId]);
      await audit(q, r.org_id, actor, "role.delete", roleId);
      await enqueue(q, r.org_id, "role", roleId);
    });
  }

  async grant(roleId: string, personId: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const r = await this.liveRole(q, roleId);
      if ((r.source === "directory") !== actor.startsWith("directory:"))
        throw new Refused("a role is fed by its directory or edited by an admin, never both");
      const [p] = await q.query<{ active: boolean }>("select active from person where id = $1 and org_id = $2", [
        personId,
        r.org_id,
      ]);
      if (!p) throw new Refused("the person is not in this role's organization");
      if (!p.active) throw new Refused("a deactivated person cannot hold a role");
      const added = await q.query(
        "insert into role_holder (role_id, person_id, given_by) values ($1, $2, $3) on conflict do nothing returning 1",
        [roleId, personId, actor],
      );
      if (added.length) {
        await audit(q, r.org_id, actor, "role.grant", roleId, { person: personId });
        await enqueue(q, r.org_id, "role", roleId);
      }
    });
  }

  async revoke(roleId: string, personId: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const [r] = await q.query<{ org_id: string; source: string }>("select org_id, source from role where id = $1", [
        roleId,
      ]);
      if (!r) throw new Refused("no such role");
      if ((r.source === "directory") !== actor.startsWith("directory:"))
        throw new Refused("a role is fed by its directory or edited by an admin, never both");
      await this.keepAnAdmin(q, roleId, personId, actor);
      const gone = await q.query("delete from role_holder where role_id = $1 and person_id = $2 returning 1", [
        roleId,
        personId,
      ]);
      if (gone.length) {
        await audit(q, r.org_id, actor, "role.revoke", roleId, { person: personId });
        await enqueue(q, r.org_id, "role", roleId);
      }
    });
  }

  async holders(roleId: string): Promise<string[]> {
    const rows = await this.db.query<{ person_id: string }>(
      "select person_id from role_holder where role_id = $1 order by person_id",
      [roleId],
    );
    return rows.map((r) => r.person_id);
  }

  /** The audit log, filtered by who, by kind of change, and by time. */
  async auditLog(orgId: string, opts: AuditFilter = {}) {
    const where = ["org_id = $1"];
    const args: unknown[] = [orgId];
    const add = (sql: string, v: unknown) => {
      args.push(v);
      where.push(sql.replaceAll("?", `$${args.length}`));
    };
    if (opts.actor) add("actor = ?", opts.actor);
    if (opts.actorPrefix) add("actor like ?", `${opts.actorPrefix}%`);
    if (opts.action) add("action like ?", `${opts.action}%`);
    if (opts.about) add("(subject = ? or detail->>'person' = ?)", opts.about);
    if (opts.since) add("at >= ?", opts.since);
    if (opts.before) add("at < ?", opts.before);
    if (opts.hideSignIns) where.push("action <> 'person.sign_in'");
    args.push(opts.limit ?? 10_000);
    return this.db.query<AuditEntry>(
      `select at, actor, action, subject, detail from audit where ${where.join(" and ")}
       order by id ${opts.newestFirst ? "desc" : "asc"} limit $${args.length}`,
      args,
    );
  }

  /** Creates or renames the role a directory group feeds. Returns its id. */
  async directoryGroup(g: { orgId: string; directoryId: string; groupId: string; label: string }) {
    const actor = `directory:${g.directoryId}`;
    const [r] = await this.db.query<{ id: string; label: string }>(
      "select id, label from role where directory_group_id = $1 and org_id = $2 and deleted_at is null",
      [g.groupId, g.orgId],
    );
    if (r) {
      if (r.label !== g.label) await this.renameRole(r.id, g.label, actor);
      return r.id;
    }
    const role = await this.createRole(g.orgId, g.label, actor, { directoryId: g.directoryId, groupId: g.groupId });
    return role.id;
  }

  async directoryGroupDeleted(orgId: string, directoryId: string, groupId: string) {
    const [r] = await this.db.query<{ id: string }>(
      "select id from role where directory_group_id = $1 and org_id = $2 and deleted_at is null",
      [groupId, orgId],
    );
    if (r) await this.deleteRole(r.id, `directory:${directoryId}`);
  }

  /**
   * The person a directory user is. A new one is added only on a verified domain.
   * An inactive directory user is deactivated here.
   */
  async directoryUser(u: { orgId: string; directoryId: string; email: string; name?: string; active: boolean }) {
    const actor = `directory:${u.directoryId}`;
    const [p] = await this.db.query<{ id: string; active: boolean }>(
      "select id, active from person where org_id = $1 and lower(email) = lower($2)",
      [u.orgId, u.email],
    );
    if (p) {
      if (!u.active && p.active) await this.deactivate(p.id, actor);
      return p.active && u.active ? p.id : undefined;
    }
    if (!u.active) return undefined;
    if (!(await this.emailVerified(u.orgId, u.email))) return undefined;
    return this.db.tx(async (q) => {
      const [row] = await q.query<{ id: string }>(
        "insert into person (org_id, email, name) values ($1, $2, $3) returning id",
        [u.orgId, u.email, u.name ?? null],
      );
      await audit(q, u.orgId, actor, "person.create", row!.id, { email: u.email, via: "directory" });
      await enqueue(q, u.orgId, "person", row!.id);
      return row!.id;
    });
  }

  /** Fail closed: a lost directory leaves every role it fed holding nobody, until someone puts it right. */
  async directoryLost(orgId: string, directoryId: string) {
    await this.db.tx(async (q) => {
      const roles = await q.query<{ id: string }>(
        "select id from role where org_id = $1 and directory_id = $2 and deleted_at is null",
        [orgId, directoryId],
      );
      for (const r of roles) {
        await q.query("delete from role_holder where role_id = $1", [r.id]);
        await enqueue(q, orgId, "role", r.id);
      }
      await audit(q, orgId, `directory:${directoryId}`, "directory.lost", directoryId, {
        emptied: roles.map((r) => r.id),
      });
    });
  }

  /**
   * An organization always keeps at least one admin, so it can never lock itself out.
   * Its directory is the exception: a leaver loses everything, as least privilege demands.
   */
  private async keepAnAdmin(q: Queryable, roleId: string, personId: string, actor: Actor) {
    if (actor.startsWith("directory:")) return;
    const [r] = await q.query<{ admins: boolean; operators: boolean }>("select admins, operators from role where id = $1", [
      roleId,
    ]);
    if (!r?.admins && !r?.operators) return;
    const holds = await q.query("select 1 from role_holder where role_id = $1 and person_id = $2", [roleId, personId]);
    if (!holds.length) return;
    const others = await q.query(
      `select 1 from role_holder h join person p on p.id = h.person_id
       where h.role_id = $1 and h.person_id <> $2 and p.active`,
      [roleId, personId],
    );
    if (!others.length)
      throw new Refused(r.admins ? "an organization keeps at least one admin" : "Treadle keeps at least one operator");
  }

  /** True when the person is active and holds their organization's Admins role now. */
  async isAdmin(personId: string) {
    const rows = await this.db.query(
      `select 1 from person p join role r on r.org_id = p.org_id and r.admins and r.deleted_at is null
       join role_holder h on h.role_id = r.id and h.person_id = p.id
       where p.id = $1 and p.active`,
      [personId],
    );
    return rows.length > 0;
  }

  /** True when the person is active and holds the home organization's Operators role now. */
  async isOperator(personId: string) {
    const rows = await this.db.query(
      `select 1 from person p join org o on o.id = p.org_id and o.home
       join role r on r.org_id = p.org_id and r.operators and r.deleted_at is null
       join role_holder h on h.role_id = r.id and h.person_id = p.id
       where p.id = $1 and p.active`,
      [personId],
    );
    return rows.length > 0;
  }

  async operatorsRole() {
    const [r] = await this.db.query<{ id: string }>(
      "select r.id from role r join org o on o.id = r.org_id and o.home where r.operators and r.deleted_at is null",
    );
    return r?.id;
  }

  /** Every organization, with counts only: the instance page never shows who is in one. */
  orgs() {
    return this.db.query<{ id: string; name: string; home: boolean; created_at: string; people: number; products: number; domains: string[] }>(
      `select o.id, o.name, o.home, o.created_at,
         (select count(*)::int from person p where p.org_id = o.id and p.active) as people,
         (select count(*)::int from product x where x.org_id = o.id) as products,
         coalesce((select array_agg(d.domain order by d.domain) from org_domain d where d.org_id = o.id and d.verified_at is not null), '{}') as domains
       from org o order by o.home desc, lower(o.name)`,
    );
  }

  /** Sets up an organization the way the CLI does: verified domain, first admin, optional WorkOS link. */
  async setUpOrg(s: { name: string; domain: string; admin: string; workos?: string; home?: boolean }, actor: Actor) {
    const taken = await this.db.query("select 1 from org_domain where domain = $1", [s.domain.toLowerCase()]);
    if (taken.length) throw new Refused(`${s.domain.toLowerCase()} belongs to another organization`);
    const org = await this.createOrg(s.name, actor, { home: s.home });
    await this.verifyDomain(org.id, s.domain, actor);
    if (s.workos) await this.linkWorkos(org.id, s.workos, actor);
    const admin = await this.invite(org.id, s.admin, actor);
    await this.grant(await this.adminsRole(org.id), admin, actor);
    if (s.home) await this.grant((await this.operatorsRole())!, admin, actor);
    return org;
  }

  async adminsRole(orgId: string) {
    const [r] = await this.db.query<{ id: string }>(
      "select id from role where org_id = $1 and admins and deleted_at is null",
      [orgId],
    );
    return r!.id;
  }

  /** Adds a person before their first sign-in, so an admin can give them roles. Verified domains only. */
  async invite(orgId: string, email: string, actor: Actor, name?: string): Promise<string> {
    if (!(await this.emailVerified(orgId, email)))
      throw new Refused("this email is not on a domain the organization has verified");
    return this.db.tx(async (q) => {
      const taken = await q.query("select 1 from person where org_id = $1 and lower(email) = lower($2)", [
        orgId,
        email,
      ]);
      if (taken.length) throw new Refused("this person is already here");
      const [p] = await q.query<{ id: string }>(
        "insert into person (org_id, email, name) values ($1, $2, $3) returning id",
        [orgId, email, name ?? null],
      );
      await audit(q, orgId, actor, "person.create", p!.id, { email, via: "invite" });
      await enqueue(q, orgId, "person", p!.id);
      return p!.id;
    });
  }

  people(orgId: string) {
    return this.db.query<PersonRow>(
      `select p.id, p.org_id, p.email, p.name, p.active, p.created_at, p.last_sign_in_at,
         coalesce(array_agg(r.label order by r.label) filter (where r.id is not null), '{}') as roles
       from person p
       left join role_holder h on h.person_id = p.id
       left join role r on r.id = h.role_id and r.deleted_at is null
       where p.org_id = $1 group by p.id order by p.active desc, lower(p.email)`,
      [orgId],
    );
  }

  roles(orgId: string) {
    return this.db.query<RoleRow>(
      `select r.id, r.org_id, r.label, r.source, r.admins, r.operators, r.directory_id, r.directory_group_id,
         count(h.person_id)::int as holders
       from role r left join role_holder h on h.role_id = r.id
       where r.org_id = $1 and r.deleted_at is null group by r.id order by r.admins desc, lower(r.label)`,
      [orgId],
    );
  }

  /** Every role label the organization ever had, deleted ones too, for reading the audit log. */
  async roleLabels(orgId: string) {
    const rows = await this.db.query<{ id: string; label: string }>("select id, label from role where org_id = $1", [
      orgId,
    ]);
    return new Map(rows.map((r) => [r.id, r.label]));
  }

  /** The roles a person holds, with who gave each and since when. */
  heldRoles(personId: string) {
    return this.db.query<{ id: string; label: string; source: "local" | "directory"; admins: boolean; since: string; given_by: string | null }>(
      `select r.id, r.label, r.source, r.admins, h.since, h.given_by
       from role_holder h join role r on r.id = h.role_id and r.deleted_at is null
       where h.person_id = $1 order by lower(r.label)`,
      [personId],
    );
  }

  /** The people who hold a role, with since when. */
  holdersOf(roleId: string) {
    return this.db.query<PersonRow & { since: string; given_by: string | null }>(
      `select p.id, p.org_id, p.email, p.name, p.active, p.created_at, p.last_sign_in_at, '{}'::text[] as roles,
         h.since, h.given_by
       from role_holder h join person p on p.id = h.person_id where h.role_id = $1 order by lower(p.email)`,
      [roleId],
    );
  }

  /** The person's signed-in sessions, newest first. */
  async sessions(personId: string) {
    const rows = await this.db.query<{ id: string; payload: { loginTs?: number }; expires_at: string | null }>(
      `select id, payload, expires_at from oidc_store
       where model = 'Session' and payload->>'accountId' = $1 and (expires_at is null or expires_at > now())`,
      [personId],
    );
    return rows
      .map((r) => ({ id: r.id, since: r.payload.loginTs ? new Date(r.payload.loginTs * 1000) : undefined, expires: r.expires_at }))
      .sort((a, b) => (b.since?.getTime() ?? 0) - (a.since?.getTime() ?? 0));
  }

  /** Signs a person out everywhere: sessions, grants and tokens. */
  async endSessions(personId: string, actor: Actor) {
    await this.db.tx(async (q) => {
      const [p] = await q.query<{ org_id: string }>("select org_id from person where id = $1", [personId]);
      if (!p) throw new Refused("no such person");
      await q.query("delete from oidc_store where payload->>'accountId' = $1", [personId]);
      await queueLogouts(q, this.logoutClients, personId);
      await audit(q, p.org_id, actor, "person.sign_out", personId);
    });
  }

  /** Verified domains and open claims. */
  async domains(orgId: string) {
    const verified = await this.db.query<{ domain: string; verified_at: string }>(
      "select domain, verified_at from org_domain where org_id = $1 and verified_at is not null order by domain",
      [orgId],
    );
    const claims = await this.db.query<{ domain: string; token: string; created_at: string; checked_at: string | null }>(
      `select c.domain, c.token, c.created_at, c.checked_at from domain_claim c
       where c.org_id = $1 and not exists (select 1 from org_domain d where d.domain = c.domain and d.org_id = c.org_id and d.verified_at is not null)
       order by c.domain`,
      [orgId],
    );
    return { verified, claims };
  }

  /** Starts proving a domain: the organization puts the returned value in a DNS TXT record. */
  async claimDomain(orgId: string, domain: string, actor: Actor) {
    const d = domain.trim().toLowerCase().replace(/\.$/, "");
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) throw new Refused("that is not a domain name");
    const token = `treadle-verify=${randomBytes(16).toString("base64url")}`;
    return this.db.tx(async (q) => {
      const [row] = await q.query<{ token: string }>(
        `insert into domain_claim (org_id, domain, token) values ($1, $2, $3)
         on conflict (org_id, domain) do update set org_id = excluded.org_id returning token`,
        [orgId, d, token],
      );
      await audit(q, orgId, actor, "domain.claim", d);
      return { domain: d, token: row!.token };
    });
  }

  /** Looks for the claim's TXT record and verifies the domain when it is there. */
  async checkDomain(orgId: string, domain: string, actor: Actor, lookup: TxtLookup) {
    const [claim] = await this.db.query<{ token: string }>(
      "select token from domain_claim where org_id = $1 and domain = $2",
      [orgId, domain],
    );
    if (!claim) throw new Refused("no such domain claim");
    await this.db.query("update domain_claim set checked_at = now() where org_id = $1 and domain = $2", [orgId, domain]);
    const records = await lookup(domain).catch(() => [] as string[][]);
    if (!records.some((parts) => parts.join("") === claim.token)) return false;
    await this.verifyDomain(orgId, domain, actor);
    return true;
  }

  async role(roleId: string) {
    const [r] = await this.db.query<Role & { admins: boolean; deleted_at: string | null }>(
      "select id, org_id, label, source, admins, deleted_at from role where id = $1",
      [roleId],
    );
    return r && !r.deleted_at ? r : undefined;
  }

  private async liveRole(q: Queryable, roleId: string) {
    const [r] = await q.query<Role & { deleted_at: string | null; admins: boolean; operators: boolean }>(
      "select id, org_id, label, source, deleted_at, admins, operators from role where id = $1",
      [roleId],
    );
    if (!r || r.deleted_at) throw new Refused("no such role");
    return r;
  }
}
