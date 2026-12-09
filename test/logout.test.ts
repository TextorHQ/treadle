import { createServer, type Server } from "node:http";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "./browser.js";
import { CLIENT, startTreadle } from "./helpers.js";

let t: Awaited<ReturnType<typeof startTreadle>>;
let product: Server;
let hits: URLSearchParams[];
let answer: number;
let ben: string;
let ana: string;

beforeEach(async () => {
  hits = [];
  answer = 200;
  product = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      hits.push(new URLSearchParams(body));
      res.statusCode = answer;
      res.end();
    });
  });
  await new Promise<void>((r) => product.listen(0, "127.0.0.1", r));
  const { port } = product.address() as { port: number };
  t = await startTreadle({
    clients: [
      { ...CLIENT, client_name: "Mordant", backchannel_logout_uri: `http://127.0.0.1:${port}/logout` },
      { ...CLIENT, client_id: "quiet", client_name: "Quiet" },
    ],
  });
  ana = await t.directory.invite(t.orgId, "ana@acme.test", "system");
  ben = await t.directory.invite(t.orgId, "ben@acme.test", "system");
  await t.directory.grant(await t.directory.adminsRole(t.orgId), ana, "system");
});
afterEach(async () => {
  await t.close();
  await new Promise((r) => product.close(r));
});

const verify = (token: string) =>
  jwtVerify(token, createRemoteJWKSet(new URL(`${t.issuer}/jwks`)), { issuer: t.issuer, audience: "mordant", typ: "logout+jwt" });

async function expectLogoutToken() {
  expect(hits).toHaveLength(1);
  const { payload } = await verify(hits[0]!.get("logout_token")!);
  expect(payload.sub).toBe(ben);
  expect(payload.events).toEqual({ "http://schemas.openid.net/event/backchannel-logout": {} });
  expect(payload.iat).toBeTypeOf("number");
  expect(payload.exp).toBeGreaterThan(payload.iat!);
  expect(payload.jti).toBeTypeOf("string");
  expect(payload).not.toHaveProperty("nonce");
  expect(payload).not.toHaveProperty("sid");
}

describe("back-channel logout", () => {
  it("tells a product when a person is deactivated", async () => {
    await t.directory.deactivate(ben, "system");
    expect(hits).toHaveLength(0);
    expect(await t.logout.runDue()).toBe(1);
    await expectLogoutToken();
    expect(await t.logout.runDue()).toBe(0);
  });

  it("tells a product when a person is signed out everywhere", async () => {
    await t.directory.endSessions(ben, ana);
    await t.logout.runDue();
    await expectLogoutToken();
  });

  it("sends nothing to a product with no logout address", async () => {
    await t.directory.deactivate(ben, "system");
    const rows = await t.db.query<{ client_id: string }>("select client_id from logout_job");
    expect(rows.map((r) => r.client_id)).toEqual(["mordant"]);
  });

  it("keeps the job and its error when the product answers 503, then delivers", async () => {
    answer = 503;
    await t.directory.deactivate(ben, "system");
    expect(await t.logout.runDue()).toBe(0);
    const [job] = await t.db.query<{ attempts: number; last_error: string }>("select attempts, last_error from logout_job");
    expect(job!.attempts).toBe(1);
    expect(job!.last_error).toContain("503");
    // Backed off: not due yet.
    expect(await t.logout.runDue()).toBe(0);
    expect(hits).toHaveLength(1);
    answer = 200;
    await t.db.query("update logout_job set next_at = now()");
    expect(await t.logout.runDue()).toBe(1);
    expect(hits).toHaveLength(2);
    const [after] = await t.db.query<{ done_at: string | null }>("select done_at from logout_job");
    expect(after!.done_at).not.toBeNull();
  });

  it("stops trying a day after the removal and keeps the error", async () => {
    answer = 503;
    await t.directory.deactivate(ben, "system");
    await t.logout.runDue();
    await t.db.query("update logout_job set next_at = now(), created_at = now() - interval '25 hours'");
    await t.logout.runDue();
    await t.db.query("update logout_job set next_at = now() where next_at < 'infinity'");
    await t.logout.runDue();
    expect(hits).toHaveLength(2);
    const [job] = await t.db.query<{ last_error: string; done_at: string | null }>("select last_error, done_at from logout_job");
    expect(job!.last_error).toContain("503");
    expect(job!.done_at).toBeNull();
  });

  it("shows on the person page whether the product was told", async () => {
    answer = 503;
    await t.directory.endSessions(ben, ana);
    const b = new Browser("ana@acme.test");
    const waiting = await b.go(`${t.issuer}/admin/people/${ben}`);
    expect(waiting.html).toContain("Mordant: <strong>Waiting</strong>");
    expect(waiting.html).not.toContain("Quiet:");
    await t.logout.runDue();
    expect((await b.go(`${t.issuer}/admin/people/${ben}`)).html).toContain("503");
    answer = 200;
    await t.db.query("update logout_job set next_at = now()");
    await t.logout.runDue();
    expect((await b.go(`${t.issuer}/admin/people/${ben}`)).html).toContain("Mordant: Told to end their sessions");
  });
});
