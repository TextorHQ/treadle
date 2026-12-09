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

/** What a sign-in upstream (WorkOS, email) says about the person. */
export interface SignIn {
  orgId: string;
  email: string;
  idpSubject: string;
  name?: string;
}

export class Refused extends Error {}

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

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

/** Organizations, people and roles. Every change writes an audit row in the same transaction. */
export class Directory {
  constructor(private db: Db) {}

  async createOrg(name: string, actor: Actor): Promise<Org> {
    return this.db.tx(async (q) => {
      const [org] = await q.query<Org>("insert into org (name) values ($1) returning id, name", [name]);
      await audit(q, org!.id, actor, "org.create", org!.id, { name });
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
      }
      if (!p!.active) throw new Refused("this person has been deactivated");
      await audit(q, s.orgId, p!.id, "person.sign_in", p!.id);
      return p!;
    });
  }

  async person(id: string): Promise<(Person & { org_name: string }) | undefined> {
    const [p] = await this.db.query<Person & { org_name: string }>(
      `select p.id, p.org_id, p.email, p.name, p.active, o.name as org_name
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
      const [admins] = await q.query<{ id: string }>(
        "select id from role where org_id = $1 and admins and deleted_at is null",
        [p.org_id],
      );
      if (admins) await this.keepAnAdmin(q, admins.id, personId, actor);
      const held = await q.query<{ role_id: string }>(
        "delete from role_holder where person_id = $1 returning role_id",
        [personId],
      );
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
        "insert into role_holder (role_id, person_id) values ($1, $2) on conflict do nothing returning 1",
        [roleId, personId],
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

  async auditLog(orgId: string, opts: { newestFirst?: boolean; limit?: number } = {}) {
    return this.db.query<{ at: string; actor: string; action: string; subject: string; detail: Record<string, unknown> }>(
      `select at, actor, action, subject, detail from audit where org_id = $1
       order by id ${opts.newestFirst ? "desc" : "asc"} limit $2`,
      [orgId, opts.limit ?? 10_000],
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
    const [r] = await q.query<{ admins: boolean }>("select admins from role where id = $1", [roleId]);
    if (!r?.admins) return;
    const holds = await q.query("select 1 from role_holder where role_id = $1 and person_id = $2", [roleId, personId]);
    if (!holds.length) return;
    const others = await q.query(
      `select 1 from role_holder h join person p on p.id = h.person_id
       where h.role_id = $1 and h.person_id <> $2 and p.active`,
      [roleId, personId],
    );
    if (!others.length) throw new Refused("an organization keeps at least one admin");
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
      return p!.id;
    });
  }

  people(orgId: string) {
    return this.db.query<Person & { roles: string[] }>(
      `select p.id, p.org_id, p.email, p.name, p.active,
         coalesce(array_agg(r.label order by r.label) filter (where r.id is not null), '{}') as roles
       from person p
       left join role_holder h on h.person_id = p.id
       left join role r on r.id = h.role_id and r.deleted_at is null
       where p.org_id = $1 group by p.id order by p.active desc, lower(p.email)`,
      [orgId],
    );
  }

  roles(orgId: string) {
    return this.db.query<Role & { admins: boolean; holders: number }>(
      `select r.id, r.org_id, r.label, r.source, r.admins, count(h.person_id)::int as holders
       from role r left join role_holder h on h.role_id = r.id
       where r.org_id = $1 and r.deleted_at is null group by r.id order by r.admins desc, lower(r.label)`,
      [orgId],
    );
  }

  async role(roleId: string) {
    const [r] = await this.db.query<Role & { admins: boolean; deleted_at: string | null }>(
      "select id, org_id, label, source, admins, deleted_at from role where id = $1",
      [roleId],
    );
    return r && !r.deleted_at ? r : undefined;
  }

  private async liveRole(q: Queryable, roleId: string) {
    const [r] = await q.query<Role & { deleted_at: string | null; admins: boolean }>(
      "select id, org_id, label, source, deleted_at, admins from role where id = $1",
      [roleId],
    );
    if (!r || r.deleted_at) throw new Refused("no such role");
    return r;
  }
}
