import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { loadConfig } from "../src/config.js";
import { CLIENT, FakeMailer, redeem, startTreadle } from "./helpers.js";

let clock = new Date("2030-01-01T09:00:00Z").getTime();
const advance = (ms: number) => void (clock += ms);
let mail: FakeMailer;
let t: Awaited<ReturnType<typeof startTreadle>>;

beforeEach(async () => {
  mail = new FakeMailer();
  t = await startTreadle({ mailer: mail, now: () => new Date(clock) });
});
afterEach(() => t.close());

/** One browser: keeps cookies, and walks Treadle's pages by hand. */
class Browser {
  jar = new Map<string, string>();
  uid = "";
  verifier = randomBytes(32).toString("base64url");

  private async fetch(url: string, init: RequestInit = {}) {
    const res = await fetch(new URL(url, t.issuer), {
      redirect: "manual",
      ...init,
      headers: { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), ...init.headers },
    });
    for (const c of res.headers.getSetCookie()) {
      const [k, ...v] = c.split(";")[0]!.split("=");
      this.jar.set(k!.trim(), v.join("="));
    }
    return res;
  }

  post(path: string, form: Record<string, string>) {
    return this.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    });
  }

  /** Follows redirects until the product's address, or until a page. */
  async follow(res: Response): Promise<{ page?: Response; callback?: URL }> {
    for (let i = 0; i < 20; i++) {
      const next = res.headers.get("location");
      if (!next) return { page: res };
      const url = new URL(next, t.issuer);
      if (next.startsWith(CLIENT.redirect_uris[0]!)) return { callback: url };
      res = await this.fetch(url.toString());
    }
    throw new Error("too many redirects");
  }

  /** Starts a sign-in with no hint and lands on the email page. */
  async begin() {
    const q = new URLSearchParams({
      client_id: CLIENT.client_id,
      redirect_uri: CLIENT.redirect_uris[0]!,
      response_type: "code",
      scope: "openid email profile org",
      nonce: "n1",
      state: "s1",
      code_challenge: createHash("sha256").update(this.verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const { page } = await this.follow(await this.fetch(`/auth?${q}`));
    this.uid = new URL(page!.url).pathname.split("/")[2]!;
    return this;
  }

  /** Enters an email. Returns the page the person sees next. */
  async enterEmail(email: string) {
    const { page } = await this.follow(await this.post(`/interaction/${this.uid}`, { email }));
    return { status: page!.status, html: await page!.text() };
  }

  async enterCode(code: string) {
    const res = await this.post(`/interaction/${this.uid}/code`, { code });
    const out = await this.follow(res);
    return out.callback ? { callback: out.callback } : { html: await out.page!.text(), status: out.page!.status };
  }

  async resend() {
    const { page } = await this.follow(await this.post(`/interaction/${this.uid}/code/resend`, {}));
    return page!.text();
  }
}

const lastCode = () => /Your code is (\d{6})/.exec(mail.sent.at(-1)!.text)![1]!;
const wrongCode = () => (lastCode() === "000000" ? "111111" : "000000");
/** A page with the interaction's address taken out, so two pages can be compared. */
const same = (html: string) => html.replaceAll(/interaction\/[\w-]+/g, "interaction/UID");

async function idToken(b: Browser, callback: URL) {
  const { status, body } = await redeem(t.issuer, callback.searchParams.get("code")!, b.verifier);
  expect(status).toBe(200);
  const jwks = createRemoteJWKSet(new URL(`${t.issuer}/jwks`));
  return (await jwtVerify(body.id_token!, jwks, { issuer: t.issuer, audience: CLIENT.client_id })).payload;
}

describe("sign-in by email code", () => {
  it("signs a person in with the code from the mail", async () => {
    const b = await new Browser().begin();
    const page = await b.enterEmail("Ana@acme.test");
    expect(page.status).toBe(200);
    expect(page.html).toContain("If this address can sign in here, we sent it a code");
    expect(page.html).toContain('inputmode="numeric"');
    expect(page.html).toContain('autocomplete="one-time-code"');

    expect(mail.sent).toHaveLength(1);
    const [m] = mail.sent;
    expect(m).toMatchObject({ to: "ana@acme.test", subject: "Your sign-in code" });
    expect(m!.text).toContain("mordant");
    expect(m!.text).toContain("10 minutes");
    expect(m!.text).not.toMatch(/https?:\/\//);

    const out = await b.enterCode(lastCode());
    const payload = await idToken(b, out.callback!);
    expect(payload).toMatchObject({ email: "ana@acme.test", email_verified: true, org_id: t.orgId });
    const [person] = await t.db.query<{ id: string }>("select id from person where email = 'ana@acme.test'");
    expect(payload.sub).toBe(person!.id);

    const [row] = await t.db.query<{ detail: { via?: string } }>("select detail from audit where action = 'person.sign_in'");
    expect(row!.detail.via).toBe("email");
    expect(await t.db.query("select 1 from email_code")).toHaveLength(0);
  });

  it("signs an invited person in as the same person", async () => {
    const id = await t.directory.invite(t.orgId, "bo@acme.test", "system");
    const b = await new Browser().begin();
    await b.enterEmail("bo@acme.test");
    const payload = await idToken(b, (await b.enterCode(lastCode())).callback!);
    expect(payload.sub).toBe(id);
  });

  it("works once", async () => {
    const b = await new Browser().begin();
    await b.enterEmail("ana@acme.test");
    const code = lastCode();
    expect((await b.enterCode(code)).callback).toBeTruthy();
    expect((await b.enterCode(code)).callback).toBeUndefined();
  });

  it("ends a code after five wrong tries, even for the right code", async () => {
    const b = await new Browser().begin();
    await b.enterEmail("ana@acme.test");
    const right = lastCode();
    for (let i = 0; i < 5; i++) {
      const out = await b.enterCode(wrongCode() === right ? "222222" : wrongCode());
      expect(out.status).toBe(400);
      expect(out.html).toContain("that code is wrong or has run out");
    }
    const out = await b.enterCode(right);
    expect(out.callback).toBeUndefined();
    expect(out.html).toContain("that code is wrong or has run out");
  });

  it("refuses a code after 10 minutes, and takes it before", async () => {
    const late = await new Browser().begin();
    await late.enterEmail("ana@acme.test");
    advance(10 * 60_000 + 1000);
    expect((await late.enterCode(lastCode())).callback).toBeUndefined();

    advance(2 * 60_000);
    const ok = await new Browser().begin();
    await ok.enterEmail("ana@acme.test");
    advance(9 * 60_000);
    expect((await ok.enterCode(lastCode())).callback).toBeTruthy();
  });

  it("does not take a code from another sign-in", async () => {
    const a = await new Browser().begin();
    await a.enterEmail("ana@acme.test");
    const code = lastCode();
    const other = await new Browser().begin();
    await other.enterEmail("nobody@nowhere.test");
    expect((await other.enterCode(code)).callback).toBeUndefined();
    // Nor from a browser that has no sign-in at all, or one posting to another's address.
    const stranger = new Browser();
    stranger.uid = a.uid;
    const res = await stranger.post(`/interaction/${a.uid}/code`, { code });
    expect(res.headers.get("location") ?? "").not.toContain("callback");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await a.enterCode(code)).callback).toBeTruthy();
  });

  it("looks the same, and sends nothing, for an address no one can use", async () => {
    const known = await (await new Browser().begin()).enterEmail("ana@acme.test");
    expect(mail.sent).toHaveLength(1);
    await t.directory.invite(t.orgId, "gone@acme.test", "system");
    const [gone] = await t.db.query<{ id: string }>("select id from person where email = 'gone@acme.test'");
    await t.directory.deactivate(gone!.id, "system");
    mail.sent.length = 0;

    const unknownDomain = await (await new Browser().begin()).enterEmail("ana@nowhere.test");
    const deactivated = await (await new Browser().begin()).enterEmail("gone@acme.test");
    expect(mail.sent).toHaveLength(0);
    expect(same(unknownDomain.html)).toBe(same(known.html));
    expect(same(deactivated.html)).toBe(same(known.html));
    expect(unknownDomain.status).toBe(200);
  });

  it("sends nothing to a person who signs in another way", async () => {
    await t.directory.signIn({ orgId: t.orgId, email: "cy@acme.test", idpSubject: "workos:user_1" });
    await (await new Browser().begin()).enterEmail("cy@acme.test");
    expect(mail.sent).toHaveLength(0);
  });

  it("sends at most one a minute and five an hour to an address", async () => {
    const b = await new Browser().begin();
    await b.enterEmail("ana@acme.test");
    advance(10_000);
    await b.resend();
    expect(mail.sent).toHaveLength(1);

    for (let i = 0; i < 4; i++) {
      advance(61_000);
      await b.resend();
    }
    expect(mail.sent).toHaveLength(5);
    advance(61_000);
    const page = await b.resend();
    expect(mail.sent).toHaveLength(5);
    expect(page).toContain("If this address can sign in here, we sent it a code");

    // An hour later the address may have a code again.
    const c = await new Browser().begin();
    advance(61 * 60_000);
    await c.enterEmail("ana@acme.test");
    expect(mail.sent).toHaveLength(6);
  });

  it("sends an organization with company sign-in there, and never mails a code", async () => {
    const globex = await t.directory.createOrg("Globex", "system");
    await t.directory.verifyDomain(globex.id, "globex.test", "system");
    await t.directory.linkWorkos(globex.id, "org_01ABC", "system");
    const b = await new Browser().begin();
    const out = await b.follow(await b.post(`/interaction/${b.uid}`, { email: "dee@globex.test" }));
    expect(out.callback).toBeTruthy();
    expect(mail.sent).toHaveLength(0);
    expect((await idToken(b, out.callback!)).org_id).toBe(globex.id);
    const [row] = await t.db.query<{ detail: { via?: string } }>("select detail from audit where action = 'person.sign_in'");
    expect(row!.detail.via ?? "company").toBe("company");
  });

  it("keeps the code out of the database", async () => {
    const b = await new Browser().begin();
    await b.enterEmail("ana@acme.test");
    const code = lastCode();
    const dump = JSON.stringify([
      ...(await t.db.query("select * from email_code")),
      ...(await t.db.query("select * from email_code_send")),
      ...(await t.db.query("select * from audit")),
    ]);
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(`"${code}"`);
    const [row] = await t.db.query<{ code_hash: string }>("select code_hash from email_code");
    expect(row!.code_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("settings", () => {
  const base = { ISSUER: "https://id.example.com" };
  it("refuses SMTP_URL without MAIL_FROM", () => {
    expect(() => loadConfig({ ...base, SMTP_URL: "smtps://u:p@mail.example.com:465" })).toThrow(/MAIL_FROM is needed when SMTP_URL is set/);
  });
  it("takes both, or neither", () => {
    expect(loadConfig({ ...base, SMTP_URL: "smtp://mail.example.com:587", MAIL_FROM: "id@example.com" }).SMTP_URL).toBeTruthy();
    expect(loadConfig(base).SMTP_URL).toBeUndefined();
  });
});
