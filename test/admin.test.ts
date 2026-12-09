import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "./browser.js";
import { csvCell } from "../src/http/admin/log.js";
import { signIn, startTreadle } from "./helpers.js";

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

const signedIn = async (email: string, path = "/admin/") => {
  const b = new Browser(email);
  const page = await b.go(`${t.issuer}${path}`);
  return { b, page };
};

describe("admin pages", () => {
  it("let an admin in through Treadle's own sign-in", async () => {
    const { page } = await signedIn("ana@acme.test");
    expect(page.status).toBe(200);
    expect(page.url).toBe(`${t.issuer}/admin/`);
    expect(page.html).toContain('<h1 class="page-title">Overview</h1>');
    expect(page.html).toContain("Acme · admin");
    expect(page.html).toContain("You're an admin because you hold Acme's");
    expect(page.html).toContain("/assets/loom/css/loom.css");
  });

  it("come back to the page asked for after sign-in", async () => {
    const { page } = await signedIn("ana@acme.test", "/admin/people");
    expect(page.url).toBe(`${t.issuer}/admin/people`);
    expect(page.html).toContain("ben@acme.test");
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
    const { b } = await signedIn("ana@acme.test");
    const list = await b.go(`${t.issuer}/admin/roles`);
    const added = await b.post(`${t.issuer}/admin/roles`, list.html, { label: "Payroll" });
    expect(added.html).toContain("Added Payroll.");
    const roleId = /\/admin\/roles\/([0-9a-f-]{36})$/.exec(added.url.split("?")[0]!)![1]!;
    const given = await b.post(`${t.issuer}/admin/roles/${roleId}/grant`, added.html, { person: ben });
    expect(given.html).toContain("ben@acme.test now holds Payroll.");
    expect(given.html).toContain(roleId);
    expect(await t.directory.holders(roleId)).toEqual([ben]);
    const log = await t.directory.auditLog(t.orgId);
    expect(log.filter((l) => l.subject === roleId).map((l) => [l.actor, l.action])).toEqual([
      [ana, "role.create"],
      [ana, "role.grant"],
    ]);
    const changes = await b.go(`${t.issuer}/admin/log`);
    expect(changes.html).toContain("Gave Payroll to ben@acme.test");
  });

  it("give and take a role from a person's page", async () => {
    const { b } = await signedIn("ana@acme.test");
    const role = await t.directory.createRole(t.orgId, "Sales", "system");
    const page = await b.go(`${t.issuer}/admin/people/${ben}`);
    expect(page.html).toContain("Invited");
    const given = await b.post(`${t.issuer}/admin/people/${ben}/grant`, page.html, { role: role.id });
    expect(given.html).toContain("ben@acme.test now holds Sales.");
    expect(given.html).toContain("given by ana@acme.test");
    const taken = await b.post(`${t.issuer}/admin/people/${ben}/revoke`, given.html, { role: role.id });
    expect(taken.html).toContain("ben@acme.test no longer holds Sales.");
    expect(await t.directory.holders(role.id)).toEqual([]);
  });

  it("filter people by state and find them", async () => {
    await signIn(t.issuer, "ben@acme.test");
    const { b } = await signedIn("ana@acme.test");
    const invited = await b.go(`${t.issuer}/admin/people?state=Invited`);
    expect(invited.html).not.toContain("ben@acme.test");
    const found = await b.go(`${t.issuer}/admin/people?q=ben`);
    expect(found.html).toContain("ben@acme.test");
    expect(found.html).not.toContain(`/admin/people/${ana}`);
  });

  it("sign a person out everywhere, and end sessions when they are deactivated", async () => {
    await signIn(t.issuer, "ben@acme.test");
    expect(await t.directory.sessions(ben)).toHaveLength(1);
    const { b } = await signedIn("ana@acme.test");
    const page = await b.go(`${t.issuer}/admin/people/${ben}`);
    const out = await b.post(`${t.issuer}/admin/people/${ben}/sign-out`, page.html, {});
    expect(out.html).toContain("ben@acme.test is signed out everywhere.");
    expect(await t.directory.sessions(ben)).toHaveLength(0);
    await signIn(t.issuer, "ben@acme.test");
    const gone = await b.post(`${t.issuer}/admin/people/${ben}/deactivate`, out.html, {});
    expect(gone.html).toContain("Deactivated ben@acme.test.");
    expect(await t.directory.sessions(ben)).toHaveLength(0);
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

  it("prove a domain with a DNS TXT record", async () => {
    const { b } = await signedIn("ana@acme.test");
    const page = await b.go(`${t.issuer}/admin/sign-in-settings`);
    const claimed = await b.post(`${t.issuer}/admin/sign-in-settings/domains`, page.html, { domain: "Acme.co" });
    const token = /<code>(treadle-verify=[\w-]+)<\/code>/.exec(claimed.html)![1]!;
    const early = await b.post(`${t.issuer}/admin/sign-in-settings/check`, claimed.html, { domain: "acme.co" });
    expect(early.html).toContain("the TXT record is not on acme.co yet");
    expect(await t.directory.emailVerified(t.orgId, "x@acme.co")).toBe(false);
    t.txt.set("acme.co", [["v=spf1 -all"], [token.slice(0, 10), token.slice(10)]]);
    const done = await b.post(`${t.issuer}/admin/sign-in-settings/check`, early.html, { domain: "acme.co" });
    expect(done.html).toContain("acme.co is verified.");
    expect(await t.directory.emailVerified(t.orgId, "x@acme.co")).toBe(true);
  });

  it("connect a product, replace its token, and never show it", async () => {
    const { b } = await signedIn("ana@acme.test");
    const page = await b.go(`${t.issuer}/admin/products`);
    const res = await b.post(`${t.issuer}/admin/products`, page.html, {
      name: "Mordant",
      scim_url: "https://mordant.test/scim/v2",
      scim_token: "t".repeat(32),
    });
    expect(res.html).toContain("Connected Mordant.");
    expect(res.html).toContain("https://mordant.test/scim/v2");
    expect(res.html).not.toContain("t".repeat(32));
    const id = /\/admin\/products\/([0-9a-f-]{36})\/token/.exec(res.html)![1]!;
    const replaced = await b.post(`${t.issuer}/admin/products/${id}/token`, res.html, { scim_token: "u".repeat(32) });
    expect(replaced.html).toContain("Replaced the token for Mordant.");
    const [row] = await t.db.query<{ scim_token: string }>("select scim_token from product where id = $1", [id]);
    expect(row!.scim_token).toBe("u".repeat(32));
  });

  it("download the log as CSV and JSON, safe for spreadsheets", async () => {
    await t.directory.createRole(t.orgId, "=HYPERLINK(1)", ana);
    const { b } = await signedIn("ana@acme.test");
    const csv = await b.go(`${t.issuer}/admin/log.csv?span=all`);
    expect(csv.html.split("\r\n")[0]).toBe("at,actor,actor_name,action,subject,what,detail");
    expect(csv.html).toContain("Added the role =HYPERLINK(1)");
    expect(csv.html).not.toMatch(/(^|,)=HYPERLINK/m);
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell('-a,"b"')).toBe(`"'-a,""b"""`);
    const json = JSON.parse((await b.go(`${t.issuer}/admin/log.json?kind=role.`)).html) as { action: string }[];
    expect(json.length).toBeGreaterThan(0);
    expect(json.every((e) => e.action.startsWith("role."))).toBe(true);
  });

  it("serve Loom's styles and Treadle's own mark", async () => {
    const css = await fetch(`${t.issuer}/assets/loom/css/loom.css`);
    expect(css.status).toBe(200);
    expect(await fetch(`${t.issuer}/assets/loom/../package.json`).then((r) => r.status)).toBe(404);
    expect(readFileSync("src/http/public/mark.svg", "utf8")).toBe(readFileSync("design/logo/mark.svg", "utf8"));
  });
});
