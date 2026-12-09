import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { CLIENT, redeem, signIn, startTreadle } from "./helpers.js";

let t: Awaited<ReturnType<typeof startTreadle>>;
beforeEach(async () => {
  t = await startTreadle();
});
afterEach(() => t.close());

describe("discovery", () => {
  it("publishes the contract's scopes, claims and signing algorithms", async () => {
    const d = await (await fetch(`${t.issuer}/.well-known/openid-configuration`)).json();
    expect(d.issuer).toBe(t.issuer);
    expect(d.scopes_supported).toEqual(expect.arrayContaining(["openid", "email", "profile", "org", "org_admin"]));
    expect(d.claims_supported).toEqual(expect.arrayContaining(["sub", "email", "email_verified", "org_id"]));
    expect(d.id_token_signing_alg_values_supported).toEqual(expect.arrayContaining(["RS256", "ES256"]));
    expect(d.code_challenge_methods_supported).toEqual(["S256"]);
    expect(d.claims_supported).not.toContain("groups");
  });
});

describe("sign-in", () => {
  it("issues an ID token with the contract's claims and no roles", async () => {
    const { callback, verifier, nonce } = await signIn(t.issuer, "ana@acme.test");
    const code = callback.searchParams.get("code");
    expect(code, callback.toString()).toBeTruthy();
    const { status, body } = await redeem(t.issuer, code!, verifier);
    expect(status).toBe(200);

    const jwks = createRemoteJWKSet(new URL(`${t.issuer}/jwks`));
    const { payload, protectedHeader } = await jwtVerify(body.id_token!, jwks, {
      issuer: t.issuer,
      audience: CLIENT.client_id,
    });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload).toMatchObject({
      email: "ana@acme.test",
      email_verified: true,
      name: "Ana Lima",
      org_id: t.orgId,
      org_name: "Acme",
      nonce,
    });
    expect(payload.sub).toMatch(/^[0-9a-f-]{36}$/);
    expect(payload).not.toHaveProperty("groups");
    expect(payload).not.toHaveProperty("roles");
  });

  it("says who is an admin only when a product asks to connect, and only for an admin", async () => {
    const claims = async (email: string, scope?: string) => {
      const { callback, verifier } = await signIn(t.issuer, email, scope);
      const { body } = await redeem(t.issuer, callback.searchParams.get("code")!, verifier);
      return JSON.parse(Buffer.from(body.id_token!.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    };
    const connect = "openid email profile org org_admin";
    const ana = await claims("ana@acme.test", connect);
    expect(ana).not.toHaveProperty("org_admin");

    await t.directory.grant(await t.directory.adminsRole(t.orgId), String(ana.sub), "system");
    expect(await claims("ana@acme.test", connect)).toMatchObject({ org_admin: true, org_id: t.orgId });
    // An ordinary sign-in never carries it, even for an admin.
    expect(await claims("ana@acme.test")).not.toHaveProperty("org_admin");
    expect(await claims("ben@acme.test", connect)).not.toHaveProperty("org_admin");
  });

  it("asks for a work email when the product gives no hint", async () => {
    const { callback } = await signIn(t.issuer, "ana@acme.test", undefined, { hint: false });
    expect(callback.searchParams.get("code")).toBeTruthy();
  });

  it("gives the same subject on every sign-in", async () => {
    const subs = [];
    for (let i = 0; i < 2; i++) {
      const { callback, verifier } = await signIn(t.issuer, "ana@acme.test");
      const { body } = await redeem(t.issuer, callback.searchParams.get("code")!, verifier);
      subs.push(JSON.parse(Buffer.from(body.id_token!.split(".")[1]!, "base64url").toString()).sub);
    }
    expect(subs[0]).toBe(subs[1]);
  });

  it("refuses an email on a domain the organization has not verified", async () => {
    const { callback } = await signIn(t.issuer, "eve@elsewhere.test");
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.has("code")).toBe(false);
  });

  it("refuses a deactivated person", async () => {
    const first = await signIn(t.issuer, "ana@acme.test");
    const { body } = await redeem(t.issuer, first.callback.searchParams.get("code")!, first.verifier);
    const sub = JSON.parse(Buffer.from(body.id_token!.split(".")[1]!, "base64url").toString()).sub;
    await t.directory.deactivate(sub, "system");

    const again = await signIn(t.issuer, "ana@acme.test");
    expect(again.callback.searchParams.get("error")).toBe("access_denied");
  });

  it("refuses a code redeemed without the PKCE verifier", async () => {
    const { callback } = await signIn(t.issuer, "ana@acme.test");
    const { status, body } = await redeem(t.issuer, callback.searchParams.get("code")!, "wrong-verifier-".repeat(4));
    expect(status).toBe(400);
    expect(body.error).toBe("invalid_grant");
  });
});
