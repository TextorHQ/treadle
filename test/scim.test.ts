import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { Directory } from "../src/directory.js";
import { ScimFeed } from "../src/scim/feed.js";
import { fakeScim } from "./fake-scim.js";
import { testSealer } from "./helpers.js";

let db: Db;
let dir: Directory;
let feed: ScimFeed;
let product: ReturnType<typeof fakeScim>;
let orgId: string;
let admin: string;
let ana: string;
let ben: string;

beforeEach(async () => {
  db = await openDb({ inMemory: true });
  dir = new Directory(db);
  product = fakeScim();
  feed = new ScimFeed(db, testSealer(), product.fetch);
  orgId = (await dir.createOrg("Acme", "system")).id;
  await dir.verifyDomain(orgId, "acme.test", "system");
  admin = (await dir.signIn({ orgId, email: "admin@acme.test", idpSubject: "0" })).id;
  ana = (await dir.signIn({ orgId, email: "ana@acme.test", idpSubject: "1" })).id;
  ben = (await dir.signIn({ orgId, email: "ben@acme.test", idpSubject: "2" })).id;
  await feed.addProduct(
    orgId,
    { name: "Mordant", scimUrl: "https://product.test/scim/v2/", scimToken: "product-token" },
    admin,
  );
  await feed.runDue(); // The organization's Admins role goes first.
});
afterEach(() => db.close());

describe("scim feed", () => {
  it("pushes a role and its holders, keyed on the role id and the person's subject", async () => {
    const role = await dir.createRole(orgId, "Payroll", admin);
    await dir.grant(role.id, ana, admin);
    await dir.grant(role.id, ben, admin);
    await feed.runDue();
    expect(product.role(role.id)).toEqual({ label: "Payroll", holders: ["ana@acme.test", "ben@acme.test"] });
    expect(product.user(ana)).toMatchObject({ userName: "ana@acme.test", active: true });
  });

  it("pushes every person, with or without a role", async () => {
    // Everyone who was here when the product was added.
    expect(product.user(ben)).toMatchObject({ userName: "ben@acme.test", active: true });
    // And someone who arrives later and holds nothing.
    const cal = await dir.invite(orgId, "cal@acme.test", admin);
    await feed.runDue();
    expect(product.user(cal)).toMatchObject({ userName: "cal@acme.test", active: true });
    const dee = (await dir.signIn({ orgId, email: "dee@acme.test", idpSubject: "4" })).id;
    await feed.runDue();
    expect(product.user(dee)).toMatchObject({ userName: "dee@acme.test", active: true });
  });

  it("pushes a removal", async () => {
    const role = await dir.createRole(orgId, "Payroll", admin);
    await dir.grant(role.id, ana, admin);
    await dir.grant(role.id, ben, admin);
    await feed.runDue();
    await dir.revoke(role.id, ben, admin);
    expect(await feed.runDue()).toBe(1);
    expect(product.role(role.id)?.holders).toEqual(["ana@acme.test"]);
  });

  it("deactivates a leaver and takes them out of every role", async () => {
    const pay = await dir.createRole(orgId, "Payroll", admin);
    const ops = await dir.createRole(orgId, "Ops", admin);
    await dir.grant(pay.id, ana, admin);
    await dir.grant(ops.id, ana, admin);
    await feed.runDue();
    await dir.deactivate(ana, admin);
    await feed.runDue();
    expect(product.user(ana)?.active).toBe(false);
    expect(product.role(pay.id)?.holders).toEqual([]);
    expect(product.role(ops.id)?.holders).toEqual([]);
  });

  it("renames a role without changing who holds it", async () => {
    const role = await dir.createRole(orgId, "Payroll", admin);
    await dir.grant(role.id, ana, admin);
    await feed.runDue();
    await dir.renameRole(role.id, "Pay", admin);
    await feed.runDue();
    expect(product.role(role.id)).toEqual({ label: "Pay", holders: ["ana@acme.test"] });
    expect(product.groups.size).toBe(2); // Admins and this role
  });

  it("deletes a deleted role at the product", async () => {
    const role = await dir.createRole(orgId, "Payroll", admin);
    await dir.grant(role.id, ana, admin);
    await feed.runDue();
    await dir.deleteRole(role.id, admin);
    await feed.runDue();
    expect(product.role(role.id)).toBeUndefined();
  });

  it("keeps a failed push, shows it, and gets it through on a retry", async () => {
    const role = await dir.createRole(orgId, "Payroll", admin);
    await dir.grant(role.id, ana, admin);
    product.failNext(1);
    expect(await feed.runDue()).toBe(0);
    const [stuck] = await feed.pending(orgId);
    expect(stuck).toMatchObject({ product: "Mordant", kind: "role", attempts: 1 });
    expect(stuck!.last_error).toMatch(/503/);
    await db.query("update scim_job set next_at = now()");
    expect(await feed.runDue()).toBe(1);
    expect(await feed.pending(orgId)).toEqual([]);
    expect(product.role(role.id)?.holders).toEqual(["ana@acme.test"]);
  });

  it("puts right a change made on the product's side", async () => {
    const role = await dir.createRole(orgId, "Payroll", admin);
    await dir.grant(role.id, ana, admin);
    await feed.runDue();
    const g = [...product.groups.values()][0]!;
    g.members = [];
    await feed.reconcile();
    await feed.runDue();
    expect(product.role(role.id)?.holders).toEqual(["ana@acme.test"]);
  });

  it("finds a role the product already has instead of making a second", async () => {
    const role = await dir.createRole(orgId, "Payroll", admin);
    await feed.runDue();
    await db.query("delete from scim_link");
    await dir.grant(role.id, ana, admin);
    await feed.runDue();
    expect(product.groups.size).toBe(2); // Admins and this role
    expect(product.role(role.id)?.holders).toEqual(["ana@acme.test"]);
  });
});
