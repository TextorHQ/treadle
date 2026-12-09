import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "./browser.js";
import { startTreadle } from "./helpers.js";

let t: Awaited<ReturnType<typeof startTreadle>>;
let ana: string;
let ben: string;

beforeEach(async () => {
  t = await startTreadle();
  ana = await t.directory.invite(t.orgId, "ana@acme.test", "system");
  ben = await t.directory.invite(t.orgId, "ben@acme.test", "system");
  await t.directory.grant(await t.directory.adminsRole(t.orgId), ana, "system");
});
afterEach(() => t.close());

const signedIn = async (email: string) => {
  const b = new Browser(email);
  const page = await b.go(`${t.issuer}/admin/`);
  return { b, page };
};

describe("admin pages", () => {
  it("let an admin in through Treadle's own sign-in", async () => {
    const { page } = await signedIn("ana@acme.test");
    expect(page.status).toBe(200);
    expect(page.url).toBe(`${t.issuer}/admin/`);
    expect(page.html).toContain("<h1 class=\"page-title\">Acme</h1>");
    expect(page.html).toContain("ben@acme.test");
    expect(page.html).toContain("/admin/assets/loom/css/loom.css");
  });

  it("keep out someone who does not hold the Admins role", async () => {
    const { page } = await signedIn("ben@acme.test");
    expect(page.status).toBe(403);
    expect(page.html).toContain("Admins role");
  });

  it("close at once when an admin loses the role", async () => {
    const { b } = await signedIn("ana@acme.test");
    await t.directory.grant(await t.directory.adminsRole(t.orgId), ben, "system");
    await t.directory.revoke(await t.directory.adminsRole(t.orgId), ana, ben);
    const again = await b.go(`${t.issuer}/admin/`);
    expect(again.status).toBe(403);
  });

  it("add a role, give it, and log who did it", async () => {
    const { b, page } = await signedIn("ana@acme.test");
    const added = await b.post(`${t.issuer}/admin/roles`, page.html, { label: "Payroll" });
    expect(added.html).toContain("Added Payroll.");
    const roleId = /href="\/admin\/roles\/([^"]+)">Payroll</.exec(added.html)![1]!;
    const rolePage = await b.go(`${t.issuer}/admin/roles/${roleId}`);
    const given = await b.post(`${t.issuer}/admin/roles/${roleId}/grant`, rolePage.html, { person: ben });
    expect(given.html).toContain("ben@acme.test now holds Payroll.");
    expect(await t.directory.holders(roleId)).toEqual([ben]);
    const log = await t.directory.auditLog(t.orgId);
    expect(log.filter((l) => l.subject === roleId).map((l) => [l.actor, l.action])).toEqual([
      [ana, "role.create"],
      [ana, "role.grant"],
    ]);
  });

  it("refuse a form without the page's CSRF value", async () => {
    const { b } = await signedIn("ana@acme.test");
    const res = await b.post(`${t.issuer}/admin/roles`, "", { label: "Sneaky" });
    expect(res.status).toBe(403);
    expect((await t.directory.roles(t.orgId)).map((r) => r.label)).not.toContain("Sneaky");
  });

  it("refuse to remove the last admin, and say why", async () => {
    const { b, page } = await signedIn("ana@acme.test");
    const admins = await t.directory.adminsRole(t.orgId);
    const res = await b.post(`${t.issuer}/admin/roles/${admins}/revoke`, page.html, { person: ana });
    expect(res.html).toContain("an organization keeps at least one admin");
    expect(await t.directory.holders(admins)).toEqual([ana]);
  });

  it("refuse to touch another organization's role", async () => {
    const other = await t.directory.createOrg("Other", "system");
    const otherAdmins = await t.directory.adminsRole(other.id);
    const { b, page } = await signedIn("ana@acme.test");
    const res = await b.post(`${t.issuer}/admin/roles/${otherAdmins}/grant`, page.html, { person: ben });
    expect(res.html).toContain("no such role");
    expect(await t.directory.holders(otherAdmins)).toEqual([]);
  });

  it("add a product and show it", async () => {
    const { b, page } = await signedIn("ana@acme.test");
    const res = await b.post(`${t.issuer}/admin/products`, page.html, {
      name: "Mordant",
      scim_url: "https://mordant.test/scim/v2",
      scim_token: "t".repeat(32),
    });
    expect(res.html).toContain("Added Mordant.");
    expect(res.html).toContain("https://mordant.test/scim/v2");
    expect(res.html).not.toContain("t".repeat(32));
  });

  it("serve Loom's styles and Treadle's own mark", async () => {
    const css = await fetch(`${t.issuer}/admin/assets/loom/css/loom.css`);
    expect(css.status).toBe(200);
    expect(await fetch(`${t.issuer}/admin/assets/loom/../package.json`).then((r) => r.status)).toBe(404);
    expect(readFileSync("src/http/public/mark.svg", "utf8")).toBe(readFileSync("design/logo/mark.svg", "utf8"));
  });
});
