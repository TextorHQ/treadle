import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "./browser.js";
import { signIn, startTreadle } from "./helpers.js";

let t: Awaited<ReturnType<typeof startTreadle>>;
let ben: string;

beforeEach(async () => {
  t = await startTreadle();
  const ana = await t.directory.invite(t.orgId, "ana@acme.test", "system");
  ben = await t.directory.invite(t.orgId, "ben@acme.test", "system");
  await t.directory.grant(await t.directory.adminsRole(t.orgId), ana, "system");
  const sales = await t.directory.createRole(t.orgId, "Sales", ana);
  await t.directory.grant(sales.id, ben, ana);
});
afterEach(() => t.close());

describe("your account", () => {
  it("shows a person their roles, who gave them, and no admin link unless they are one", async () => {
    const b = new Browser("ben@acme.test");
    const page = await b.go(`${t.issuer}/account/`);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Your roles");
    expect(page.html).toContain("<td>Sales</td><td>ana@acme.test</td>");
    expect(page.html).toContain(ben);
    expect(page.html).not.toContain('href="/admin/"');
  });

  it("links an admin to the admin pages", async () => {
    const page = await new Browser("ana@acme.test").go(`${t.issuer}/account/`);
    expect(page.html).toContain('href="/admin/"');
  });

  it("downloads what Treadle holds about you, and nobody else", async () => {
    const b = new Browser("ben@acme.test");
    await b.go(`${t.issuer}/account/`);
    const data = JSON.parse((await b.go(`${t.issuer}/account/data.json`)).html) as {
      person: { email: string };
      roles: { label: string }[];
      history: { what: string }[];
    };
    expect(data.person.email).toBe("ben@acme.test");
    expect(data.roles.map((r) => r.label)).toEqual(["Sales"]);
    expect(data.history.some((h) => h.what === "Gave Sales to ben@acme.test")).toBe(true);
  });

  it("signs you out everywhere", async () => {
    await signIn(t.issuer, "ben@acme.test");
    const b = new Browser("ben@acme.test");
    const page = await b.go(`${t.issuer}/account/`);
    expect((await t.directory.sessions(ben)).length).toBeGreaterThan(0);
    const out = await b.post(`${t.issuer}/account/sign-out-everywhere`, page.html, {});
    expect(out.html).toContain("signed out everywhere");
    expect(await t.directory.sessions(ben)).toHaveLength(0);
  });

  it("closes at once for a deactivated person", async () => {
    const b = new Browser("ben@acme.test");
    await b.go(`${t.issuer}/account/`);
    await t.directory.deactivate(ben, "system");
    const page = await b.go(`${t.issuer}/account/`);
    expect(page.status).toBe(403);
  });

  it("asks for a work email on a branded page that says what the product learns", async () => {
    const res = await fetch(
      `${t.issuer}/auth?${new URLSearchParams({
        client_id: "mordant",
        redirect_uri: "http://localhost:9/callback",
        response_type: "code",
        scope: "openid email",
        code_challenge: "x".repeat(43),
        code_challenge_method: "S256",
      })}`,
      { redirect: "manual" },
    );
    const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const page = await fetch(new URL(res.headers.get("location")!, t.issuer), { headers: { cookie: cookies } });
    const html = await page.text();
    expect(html).toContain("/assets/loom/css/loom.css");
    expect(html).toContain("What mordant learns");
    expect(html).toContain("Not your roles");
  });
});
