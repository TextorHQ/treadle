import type { Db } from "../db/index.js";
import type { Directory } from "../directory.js";

export const DSYNC_EVENTS = [
  "dsync.deleted",
  "dsync.user.created",
  "dsync.user.updated",
  "dsync.user.deleted",
  "dsync.group.created",
  "dsync.group.updated",
  "dsync.group.deleted",
  "dsync.group.user_added",
  "dsync.group.user_removed",
] as const;

interface DirectoryUser {
  id: string;
  directory_id: string;
  organization_id?: string;
  email?: string | null;
  emails?: { value: string; primary?: boolean }[];
  first_name?: string | null;
  last_name?: string | null;
  state?: string;
}

interface DirectoryGroup {
  id: string;
  directory_id: string;
  organization_id?: string;
  name: string;
}

interface WorkosEvent {
  id: string;
  event: string;
  data: Record<string, unknown>;
}

const CURSOR = "workos.events.after";

const emailOf = (u: DirectoryUser) =>
  u.email ?? u.emails?.find((e) => e.primary)?.value ?? u.emails?.[0]?.value ?? undefined;

const nameOf = (u: DirectoryUser) => [u.first_name, u.last_name].filter(Boolean).join(" ") || undefined;

/**
 * Reads WorkOS Directory Sync from the Events API, in order, and applies it to roles.
 * The Events API keeps order and can replay, so Treadle keeps its own cursor and never misses an event.
 */
export class DirectorySync {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private db: Db,
    private directory: Directory,
    private opts: { apiKey: string; api?: string },
    private fetcher: typeof fetch = fetch,
  ) {}

  /** Reads and applies every new event. Returns how many it applied. */
  async poll() {
    let applied = 0;
    for (;;) {
      const [row] = await this.db.query<{ value: string }>("select value from secret where name = $1", [CURSOR]);
      const q = new URLSearchParams({ limit: "100" });
      for (const e of DSYNC_EVENTS) q.append("events", e);
      if (row) q.set("after", row.value);
      else q.set("range_start", new Date(0).toISOString().replace(/\.\d+Z$/, "Z"));
      const res = await this.fetcher(`${this.opts.api ?? "https://api.workos.com"}/events?${q}`, {
        headers: { authorization: `Bearer ${this.opts.apiKey}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`workos events: ${res.status} ${(await res.text()).slice(0, 200)}`);
      const { data } = (await res.json()) as { data: WorkosEvent[] };
      if (!data.length) return applied;
      for (const event of data) {
        await this.apply(event);
        await this.db.query(
          `insert into secret (name, value) values ($1, $2) on conflict (name) do update set value = excluded.value`,
          [CURSOR, JSON.stringify(event.id)],
        );
        applied++;
      }
    }
  }

  /** Polls every five seconds, well inside the contract's one minute. */
  start() {
    this.timer = setInterval(async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.poll();
      } catch (err) {
        console.error("directory sync:", err);
      } finally {
        this.running = false;
      }
    }, 5000);
  }

  stop() {
    clearInterval(this.timer);
  }

  private async orgFor(workosOrgId: unknown) {
    if (typeof workosOrgId !== "string") return undefined;
    const [org] = await this.db.query<{ id: string }>("select id from org where workos_org_id = $1", [workosOrgId]);
    return org?.id;
  }

  private async apply(e: WorkosEvent) {
    const d = e.data;
    switch (e.event) {
      case "dsync.deleted": {
        const orgId = await this.orgFor(d.organization_id);
        if (orgId) await this.directory.directoryLost(orgId, String(d.id));
        return;
      }
      case "dsync.group.created":
      case "dsync.group.updated": {
        const g = d as unknown as DirectoryGroup;
        const orgId = await this.orgFor(g.organization_id);
        if (orgId)
          await this.directory.directoryGroup({ orgId, directoryId: g.directory_id, groupId: g.id, label: g.name });
        return;
      }
      case "dsync.group.deleted": {
        const g = d as unknown as DirectoryGroup;
        const orgId = await this.orgFor(g.organization_id);
        if (orgId) await this.directory.directoryGroupDeleted(orgId, g.directory_id, g.id);
        return;
      }
      case "dsync.user.created":
      case "dsync.user.updated":
      case "dsync.user.deleted": {
        const u = d as unknown as DirectoryUser;
        const orgId = await this.orgFor(u.organization_id);
        const email = emailOf(u);
        if (!orgId || !email) return;
        const active = e.event !== "dsync.user.deleted" && u.state !== "inactive";
        await this.directory.directoryUser({ orgId, directoryId: u.directory_id, email, name: nameOf(u), active });
        return;
      }
      case "dsync.group.user_added":
      case "dsync.group.user_removed": {
        const u = d.user as DirectoryUser;
        const g = d.group as DirectoryGroup;
        const directoryId = String(d.directory_id);
        const orgId = await this.orgFor(g.organization_id ?? u.organization_id);
        const email = emailOf(u);
        if (!orgId || !email) return;
        const roleId = await this.directory.directoryGroup({ orgId, directoryId, groupId: g.id, label: g.name });
        const actor = `directory:${directoryId}`;
        if (e.event === "dsync.group.user_removed") {
          const [p] = await this.db.query<{ id: string }>(
            "select id from person where org_id = $1 and lower(email) = lower($2)",
            [orgId, email],
          );
          if (p) await this.directory.revoke(roleId, p.id, actor);
          return;
        }
        const active = u.state !== "inactive";
        const personId = await this.directory.directoryUser({ orgId, directoryId, email, name: nameOf(u), active });
        if (personId) await this.directory.grant(roleId, personId, actor);
        return;
      }
    }
  }
}
