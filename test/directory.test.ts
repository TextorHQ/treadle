import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { Directory, Refused } from "../src/directory.js";

let db: Db;
let dir: Directory;
let orgId: string;
let ana: string;
let ben: string;

beforeEach(async () => {
  db = await openDb({ inMemory: true });
  dir = new Directory(db);
  orgId = (await dir.createOrg("Acme", "system")).id;
  await dir.verifyDomain(orgId, "Acme.test", "system");
  ana = (await dir.signIn({ orgId, email: "ana@acme.test", idpSubject: "1" })).id;
  ben = (await dir.signIn({ orgId, email: "ben@acme.test", idpSubject: "2" })).id;
});
afterEach(() => db.close());

describe("roles", () => {
  it("grants and revokes, and logs both with who did it", async () => {
    const role = await dir.createRole(orgId, "Payroll", ana);
    await dir.grant(role.id, ben, ana);
    expect(await dir.holders(role.id)).toEqual([ben]);
    await dir.revoke(role.id, ben, ana);
    expect(await dir.holders(role.id)).toEqual([]);
    const log = (await dir.auditLog(orgId)).filter((r) => r.subject === role.id);
    expect(log.map((r) => [r.actor, r.action])).toEqual([
      [ana, "role.create"],
      [ana, "role.grant"],
      [ana, "role.revoke"],
    ]);
  });

  it("empties a deleted role and never grants it again", async () => {
    const role = await dir.createRole(orgId, "Payroll", ana);
    await dir.grant(role.id, ben, ana);
    await dir.deleteRole(role.id, ana);
    expect(await dir.holders(role.id)).toEqual([]);
    await expect(dir.grant(role.id, ben, ana)).rejects.toThrow(Refused);
    const again = await dir.createRole(orgId, "Payroll", ana);
    expect(again.id).not.toBe(role.id);
  });

  it("keeps a role's id when it is renamed", async () => {
    const role = await dir.createRole(orgId, "Payroll", ana);
    await dir.grant(role.id, ben, ana);
    await dir.renameRole(role.id, "Pay", ana);
    expect(await dir.holders(role.id)).toEqual([ben]);
  });

  it("lets only the directory change a directory role", async () => {
    const role = await dir.createRole(orgId, "Engineering", "directory:d1", { directoryId: "d1", groupId: "group-1" });
    await expect(dir.grant(role.id, ben, ana)).rejects.toThrow(/never both/);
    await dir.grant(role.id, ben, "directory:d1");
    await expect(dir.revoke(role.id, ben, ana)).rejects.toThrow(/never both/);
    const local = await dir.createRole(orgId, "Payroll", ana);
    await expect(dir.grant(local.id, ben, "directory:d1")).rejects.toThrow(/never both/);
  });
});

describe("people", () => {
  it("removes every role from a deactivated person and refuses their sign-in", async () => {
    const role = await dir.createRole(orgId, "Payroll", ana);
    await dir.grant(role.id, ben, ana);
    await dir.deactivate(ben, ana);
    expect(await dir.holders(role.id)).toEqual([]);
    await expect(dir.signIn({ orgId, email: "ben@acme.test", idpSubject: "2" })).rejects.toThrow(/deactivated/);
    await expect(dir.grant(role.id, ben, ana)).rejects.toThrow(/deactivated/);
  });

  it("links a provider id to an existing person by verified email only once", async () => {
    const again = await dir.signIn({ orgId, email: "ANA@acme.test", idpSubject: "1" });
    expect(again.id).toBe(ana);
    await expect(dir.signIn({ orgId, email: "ana@acme.test", idpSubject: "someone-else" })).rejects.toThrow(/different sign-in/);
  });

  it("refuses a domain another organization verified", async () => {
    const other = (await dir.createOrg("Other", "system")).id;
    await expect(dir.verifyDomain(other, "acme.test", "system")).rejects.toThrow(Refused);
  });
});
