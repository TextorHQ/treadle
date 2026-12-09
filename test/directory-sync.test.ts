import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { Directory } from "../src/directory.js";
import { DirectorySync } from "../src/upstreams/directory-sync.js";
import { ScimFeed } from "../src/scim/feed.js";
import { fakeScim } from "./fake-scim.js";
import { testSealer } from "./helpers.js";

let db: Db;
let dir: Directory;
let sync: DirectorySync;
let orgId: string;
let events: { id: string; event: string; data: Record<string, unknown> }[];
let requests: URL[];

const group = { id: "dg_eng", directory_id: "dir_1", organization_id: "org_ACME", name: "Engineering" };
const user = (email: string, state = "active") => ({
  id: `du_${email}`,
  directory_id: "dir_1",
  organization_id: "org_ACME",
  email,
  first_name: "Ana",
  last_name: "Lima",
  state,
});
let n = 0;
const emit = (event: string, data: Record<string, unknown>) => events.push({ id: `event_${++n}`, event, data });

const fakeEvents: typeof fetch = async (url) => {
  const u = new URL(String(url));
  requests.push(u);
  const after = u.searchParams.get("after");
  const start = after ? events.findIndex((e) => e.id === after) + 1 : 0;
  const page = events.slice(start, start + Number(u.searchParams.get("limit")));
  return Response.json({ object: "list", data: page, list_metadata: { after: page.at(-1)?.id ?? null } });
};

const roleId = async () =>
  (await db.query<{ id: string }>("select id from role where directory_group_id = 'dg_eng'"))[0]?.id;

beforeEach(async () => {
  db = await openDb({ inMemory: true });
  dir = new Directory(db);
  sync = new DirectorySync(db, dir, { apiKey: "sk_test" }, fakeEvents);
  orgId = (await dir.createOrg("Acme", "system")).id;
  await dir.verifyDomain(orgId, "acme.test", "system");
  await dir.linkWorkos(orgId, "org_ACME", "system");
  events = [];
  requests = [];
});
afterEach(() => db.close());

describe("directory sync", () => {
  it("turns a directory group into a role and its members into holders", async () => {
    emit("dsync.group.created", group);
    emit("dsync.group.user_added", { directory_id: "dir_1", user: user("ana@acme.test"), group });
    expect(await sync.poll()).toBe(2);
    const id = await roleId();
    const [role] = await db.query<{ label: string; source: string }>("select label, source from role where id = $1", [id]);
    expect(role).toEqual({ label: "Engineering", source: "directory" });
    expect(await dir.holders(id!)).toHaveLength(1);
    expect(requests[0]!.searchParams.getAll("events")).toContain("dsync.group.user_added");
    expect(requests[0]!.searchParams.get("range_start")).toMatch(/Z$/);
  });

  it("reads on from where it stopped and never applies an event twice", async () => {
    emit("dsync.group.user_added", { directory_id: "dir_1", user: user("ana@acme.test"), group });
    await sync.poll();
    emit("dsync.group.user_removed", { directory_id: "dir_1", user: user("ana@acme.test"), group });
    expect(await sync.poll()).toBe(1);
    expect(await dir.holders((await roleId())!)).toEqual([]);
    expect(await sync.poll()).toBe(0);
  });

  it("deactivates a leaver the directory marks inactive", async () => {
    emit("dsync.group.user_added", { directory_id: "dir_1", user: user("ana@acme.test"), group });
    emit("dsync.user.updated", user("ana@acme.test", "inactive"));
    await sync.poll();
    expect(await dir.holders((await roleId())!)).toEqual([]);
    const [p] = await db.query<{ active: boolean }>("select active from person where email = 'ana@acme.test'");
    expect(p!.active).toBe(false);
  });

  it("renames a role when the group is renamed, keeping its id", async () => {
    emit("dsync.group.created", group);
    await sync.poll();
    const before = await roleId();
    emit("dsync.group.updated", { ...group, name: "Eng" });
    await sync.poll();
    expect(await roleId()).toBe(before);
    const [r] = await db.query<{ label: string }>("select label from role where id = $1", [before]);
    expect(r!.label).toBe("Eng");
  });

  it("fails closed when the directory is deleted", async () => {
    emit("dsync.group.user_added", { directory_id: "dir_1", user: user("ana@acme.test"), group });
    await sync.poll();
    emit("dsync.deleted", { id: "dir_1", organization_id: "org_ACME", state: "active" });
    await sync.poll();
    const id = (await roleId())!;
    expect(await dir.holders(id)).toEqual([]);
    const log = await dir.auditLog(orgId);
    expect(log.at(-1)).toMatchObject({ actor: "directory:dir_1", action: "directory.lost" });
  });

  it("ignores a user whose email is not on a verified domain", async () => {
    emit("dsync.group.user_added", { directory_id: "dir_1", user: user("eve@other.test"), group });
    await sync.poll();
    expect(await dir.holders((await roleId())!)).toEqual([]);
  });

  it("pushes a directory removal on to products", async () => {
    const product = fakeScim();
    const feed = new ScimFeed(db, testSealer(), product.fetch);
    await feed.addProduct(orgId, { name: "Mordant", scimUrl: "https://product.test/scim/v2", scimToken: "product-token" }, "system");
    emit("dsync.group.user_added", { directory_id: "dir_1", user: user("ana@acme.test"), group });
    await sync.poll();
    await feed.runDue();
    const id = (await roleId())!;
    expect(product.role(id)?.holders).toEqual(["ana@acme.test"]);
    emit("dsync.group.user_removed", { directory_id: "dir_1", user: user("ana@acme.test"), group });
    await sync.poll();
    await feed.runDue();
    expect(product.role(id)?.holders).toEqual([]);
  });
});
