import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { Directory, Refused } from "../src/directory.js";
import { WorkosUpstream } from "../src/upstreams/workos.js";

let db: Db;
let dir: Directory;
let orgId: string;
let calls: { url: string; body: Record<string, string> }[];
let profile: Record<string, unknown>;

const fakeWorkos: typeof fetch = async (url, init) => {
  calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
  if (calls.at(-1)!.body.code !== "good-code") return new Response("{}", { status: 400 });
  return Response.json({ access_token: "x", profile });
};

const upstream = () =>
  new WorkosUpstream(
    db,
    { clientId: "client_1", apiKey: "sk_test", redirectUri: "https://id.example.com/sso/callback" },
    fakeWorkos,
  );

beforeEach(async () => {
  db = await openDb({ inMemory: true });
  dir = new Directory(db);
  orgId = (await dir.createOrg("Acme", "system")).id;
  await dir.verifyDomain(orgId, "acme.test", "system");
  await dir.linkWorkos(orgId, "org_ACME", "system");
  calls = [];
  profile = { id: "prof_1", organization_id: "org_ACME", email: "ana@acme.test", first_name: "Ana", last_name: "Lima" };
});
afterEach(() => db.close());

describe("workos upstream", () => {
  it("sends the person to their company's connection by email domain", async () => {
    const url = new URL(await upstream().start("uid-1", { email: "ana@acme.test" }));
    expect(url.origin + url.pathname).toBe("https://api.workos.com/sso/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client_1",
      redirect_uri: "https://id.example.com/sso/callback",
      response_type: "code",
      organization: "org_ACME",
      state: "uid-1",
      login_hint: "ana@acme.test",
    });
  });

  it("refuses an email with no company sign-in", async () => {
    await expect(upstream().start("uid-1", { email: "eve@other.test" })).rejects.toThrow(Refused);
  });

  it("turns the WorkOS profile into a sign-in for the linked organization", async () => {
    const s = await upstream().finish(new URLSearchParams({ code: "good-code", state: "uid-1" }));
    expect(s).toEqual({ orgId, email: "ana@acme.test", idpSubject: "workos:prof_1", via: "company", name: "Ana Lima" });
    expect(calls[0]).toEqual({
      url: "https://api.workos.com/sso/token",
      body: { client_id: "client_1", client_secret: "sk_test", grant_type: "authorization_code", code: "good-code" },
    });
  });

  it("refuses a profile from a WorkOS organization that is not linked", async () => {
    profile.organization_id = "org_OTHER";
    await expect(upstream().finish(new URLSearchParams({ code: "good-code" }))).rejects.toThrow(/organization/);
  });

  it("refuses an error or a bad code", async () => {
    await expect(upstream().finish(new URLSearchParams({ error: "access_denied" }))).rejects.toThrow(Refused);
    await expect(upstream().finish(new URLSearchParams({ code: "bad" }))).rejects.toThrow(/failed \(400\)/);
  });
});
