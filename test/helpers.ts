import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { openDb, type Db } from "../src/db/index.js";
import { createTreadle } from "../src/server.js";
import { Sealer } from "../src/seal.js";
import type { ClientMetadata } from "oidc-provider";
import type { Upstream } from "../src/upstream.js";
import type { Mailer } from "../src/mail.js";

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

export const testSealer = () => new Sealer(randomBytes(32).toString("base64url"));

export const CLIENT = {
  client_id: "mordant",
  client_secret: "a-test-secret-that-is-long-enough-to-pass",
  redirect_uris: ["http://localhost:9/callback"],
};

/** Starts Treadle on a free port with a fake upstream that signs in whoever the email hint names. */
export async function startTreadle(opts: { db?: Db; sealer?: Sealer; clients?: ClientMetadata[]; mailer?: Mailer; now?: () => Date } = {}) {
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}`;
  const db = opts.db ?? (await openDb({ inMemory: true }));
  const upstream: Upstream = {
    async start(state, hint) {
      return `${issuer}/sso/callback?state=${state}&email=${encodeURIComponent(hint.email ?? "")}`;
    },
    async finish(q) {
      const email = q.get("email") ?? "";
      // Like a company's sign-in, the domain decides the organization; the test org is the fallback.
      const [own] = await db.query<{ org_id: string }>("select org_id from org_domain where domain = $1", [
        email.split("@")[1] ?? "",
      ]);
      return { orgId: own?.org_id ?? t.orgId, email, idpSubject: `idp|${email}`, name: "Ana Lima" };
    },
  };
  /** DNS TXT records the fake lookup answers with, by domain. */
  const txt = new Map<string, string[][]>();
  const lookup = async (name: string) => txt.get(name) ?? [];
  const t = { issuer, db, txt, orgId: "", ...(await createTreadle({ issuer, db, sealer: opts.sealer ?? testSealer(), clients: opts.clients ?? [CLIENT], upstream, mailer: opts.mailer, now: opts.now, lookup, upstreamName: "WorkOS" })) };
  await new Promise<void>((r) => t.server.listen(port, "127.0.0.1", r));
  if (!opts.db) {
    const org = await t.directory.createOrg("Acme", "system");
    t.orgId = org.id;
    await t.directory.verifyDomain(org.id, "acme.test", "system");
  }
  return {
    ...t,
    async close() {
      await new Promise((r) => t.server.close(r));
      if (!opts.db) await db.close();
    },
  };
}

/** Walks the browser side of a sign-in, keeping cookies, until Treadle redirects back to the product. */
export async function signIn(
  issuer: string,
  email: string,
  scope = "openid email profile org",
  opts: { hint?: boolean } = {},
) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const nonce = randomBytes(8).toString("hex");
  const jar = new Map<string, string>();
  let url = `${issuer}/auth?${new URLSearchParams({
    client_id: CLIENT.client_id,
    redirect_uri: CLIENT.redirect_uris[0]!,
    response_type: "code",
    scope,
    nonce,
    state: "s1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(opts.hint === false ? {} : { login_hint: email }),
  })}`;
  for (let i = 0; i < 20; i++) {
    if (url.startsWith(CLIENT.redirect_uris[0]!)) return { callback: new URL(url), verifier, nonce };
    const res = await fetch(url, {
      redirect: "manual",
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const [k, ...v] = pair!.split("=");
      jar.set(k!.trim(), v.join("="));
    }
    if (res.status === 200 && res.headers.get("content-type")?.startsWith("text/html")) {
      const action = /action="([^"]+)"/.exec(await res.text())?.[1];
      if (!action) throw new Error(`no form at ${url}`);
      const posted = await fetch(new URL(action, url), {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ email }),
      });
      url = new URL(posted.headers.get("location")!, url).toString();
      continue;
    }
    const next = res.headers.get("location");
    if (!next) throw new Error(`sign-in stopped at ${url}: ${res.status} ${await res.text()}`);
    url = new URL(next, url).toString();
  }
  throw new Error("too many redirects");
}

export async function redeem(issuer: string, code: string, verifier: string) {
  const res = await fetch(`${issuer}/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${CLIENT.client_id}:${CLIENT.client_secret}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLIENT.redirect_uris[0]!,
      code_verifier: verifier,
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

/** A mailer that keeps what it was asked to send. No socket is opened. */
export class FakeMailer implements Mailer {
  sent: { to: string; subject: string; text: string }[] = [];
  async send(mail: { to: string; subject: string; text: string }) {
    this.sent.push(mail);
  }
}
