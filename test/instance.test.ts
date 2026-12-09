import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "./browser.js";
import { startTreadle } from "./helpers.js";

let t: Awaited<ReturnType<typeof startTreadle>>;

beforeEach(async () => {
  t = await startTreadle();
  // The test org is not home; make a home org whose admin, ops@home.test, is the first operator.
  await t.directory.setUpOrg({ name: "Home", domain: "home.test", admin: "ops@home.test", home: true }, "system");
  const ana = await t.directory.invite(t.orgId, "ana@acme.test", "system");
  await t.directory.grant(await t.directory.adminsRole(t.orgId), ana, "system");
});
afterEach(() => t.close());

describe("instance page", () => {
  it("lets in an operator, and shows counts but never people", async () => {
    const b = new Browser("ops@home.test");
    const page = await b.go(`${t.issuer}/instance/`);
    expect(page.status).toBe(200);
    expect(page.html).toContain("This Treadle");
    expect(page.html).toContain(t.issuer);
    expect(page.html).toContain("RS256");
    expect(page.html).toContain("<code>mordant</code>");
    expect(page.html).toContain("Acme");
    expect(page.html).not.toContain("ana@acme.test");
  });

  it("keeps out an org admin who is not an operator", async () => {
    const page = await new Browser("ana@acme.test").go(`${t.issuer}/instance/`);
    expect(page.status).toBe(403);
    expect(page.html).toContain("Operators role");
  });

  it("adds an organization with its first admin, and refuses a taken domain", async () => {
    const b = new Browser("ops@home.test");
    const page = await b.go(`${t.issuer}/instance/`);
    const added = await b.post(`${t.issuer}/instance/orgs`, page.html, { name: "Beta", domain: "beta.test", admin: "bo@beta.test" });
    expect(added.html).toContain("Added Beta. bo@beta.test is its admin");
    const beta = (await t.directory.orgs()).find((o) => o.name === "Beta")!;
    expect(beta.domains).toEqual(["beta.test"]);
    const taken = await b.post(`${t.issuer}/instance/orgs`, added.html, { name: "Copy", domain: "acme.test", admin: "x@acme.test" });
    expect(taken.html).toContain("acme.test belongs to another organization");
    expect((await t.directory.orgs()).map((o) => o.name)).not.toContain("Copy");
    const log = await t.directory.auditLog(beta.id);
    expect(log[0]!.actor).not.toBe("system");
  });

  it("keeps at least one operator, and the role cannot be deleted", async () => {
    const ops = (await t.directory.operatorsRole())!;
    const [holder] = await t.directory.holders(ops);
    await expect(t.directory.revoke(ops, holder!, holder!)).rejects.toThrow("Treadle keeps at least one operator");
    await expect(t.directory.deleteRole(ops, holder!)).rejects.toThrow("the Operators role cannot be deleted");
    await expect(t.directory.createOrg("Second home", "system", { home: true })).rejects.toThrow("already has a home");
  });
});
