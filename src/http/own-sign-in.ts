import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { shell, esc } from "./ui.js";

/** Treadle's own pages sign in through Treadle's own OpenID Connect provider, as this client. */
export const SELF_CLIENT_ID = "treadle";
/** Where Treadle's own pages live. Each has a callback the client may use. */
export const SELF_PAGES = ["/admin", "/account", "/instance"] as const;
const SESSION_HOURS = 8;

export interface Me {
  pid: string;
  csrf: string;
}

/**
 * Adds sign-in, callback and sign-out at `base`, and a check on every other page under it:
 * a signed session cookie, and the page's CSRF value on every form.
 * The page sets `me` and `form` on the context for the routes after it.
 */
export function ownSignIn(
  app: Hono,
  opts: { issuer: string; base: (typeof SELF_PAGES)[number]; clientSecret: string; sessionKey: string; fetcher?: typeof fetch },
) {
  const { base } = opts;
  const fetcher = opts.fetcher ?? fetch;
  const secure = opts.issuer.startsWith("https:");
  const redirectUri = new URL(`${base}/callback`, opts.issuer).toString();
  const SESSION = `treadle${base.replace("/", "_")}`;
  const FLOW = `${SESSION}_flow`;
  const cookie = { httpOnly: true, secure, sameSite: "Lax" as const, path: base };

  const sign = (value: string) => createHmac("sha256", opts.sessionKey).update(`${base}:${value}`).digest("base64url");
  const pack = (data: object) => {
    const body = Buffer.from(JSON.stringify(data)).toString("base64url");
    return `${body}.${sign(body)}`;
  };
  const unpack = <T>(raw: string | undefined): T | undefined => {
    if (!raw) return undefined;
    const [body, mac] = raw.split(".");
    if (!body || !mac) return undefined;
    const want = Buffer.from(sign(body));
    const got = Buffer.from(mac);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return undefined;
    return JSON.parse(Buffer.from(body, "base64url").toString()) as T;
  };
  const stop = (c: Context, title: string, text: string, status: number) =>
    shell(c, { title, body: `<p class="lead">${text}</p><p><a href="${base}/sign-in">Sign in again</a></p>`, status });

  app.get(`${base}/sign-in`, (c) => {
    const flow = { state: randomBytes(16).toString("base64url"), verifier: randomBytes(32).toString("base64url") };
    const nonce = randomBytes(16).toString("base64url");
    const back = c.req.query("back");
    const next = back && back.startsWith(`${base}/`) && !back.startsWith("//") ? back : `${base}/`;
    setCookie(c, FLOW, pack({ ...flow, nonce, next, exp: Date.now() + 10 * 60_000 }), { ...cookie, maxAge: 600 });
    const q = new URLSearchParams({
      client_id: SELF_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email",
      state: flow.state,
      nonce,
      code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    return c.redirect(`/auth?${q}`);
  });

  app.get(`${base}/callback`, async (c) => {
    const flow = unpack<{ state: string; verifier: string; nonce: string; next: string; exp: number }>(getCookie(c, FLOW));
    deleteCookie(c, FLOW, cookie);
    const q = new URL(c.req.url).searchParams;
    if (!flow || flow.exp < Date.now() || q.get("state") !== flow.state)
      return stop(c, "Sign-in expired", "That sign-in took too long.", 400);
    if (q.get("error")) return stop(c, "Not signed in", esc(q.get("error_description") ?? q.get("error")), 403);
    const res = await fetcher(new URL("/token", opts.issuer), {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${SELF_CLIENT_ID}:${opts.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: q.get("code") ?? "",
        redirect_uri: redirectUri,
        code_verifier: flow.verifier,
      }),
    });
    if (!res.ok) return stop(c, "Not signed in", "The sign-in could not be finished.", 403);
    // The token came straight from Treadle's own token endpoint, so its payload can be read as is.
    const { id_token } = (await res.json()) as { id_token: string };
    const claims = JSON.parse(Buffer.from(id_token.split(".")[1]!, "base64url").toString()) as {
      sub: string;
      nonce?: string;
      aud: string;
    };
    if (claims.nonce !== flow.nonce || claims.aud !== SELF_CLIENT_ID)
      return stop(c, "Not signed in", "The sign-in could not be finished.", 403);
    const session = { pid: claims.sub, exp: Date.now() + SESSION_HOURS * 3600_000, csrf: randomBytes(16).toString("base64url") };
    setCookie(c, SESSION, pack(session), { ...cookie, maxAge: SESSION_HOURS * 3600 });
    return c.redirect(flow.next);
  });

  app.post(`${base}/sign-out`, (c) => {
    deleteCookie(c, SESSION, cookie);
    return shell(c, { title: "Signed out", body: `<p class="lead">You're signed out of these pages.</p><p><a href="${base}/sign-in">Sign in again</a></p>` });
  });

  app.get(base, (c) => c.redirect(`${base}/`));
  app.use(`${base}/*`, async (c, next) => {
    const s = unpack<Me & { exp: number }>(getCookie(c, SESSION));
    if (!s || s.exp < Date.now()) {
      if (c.req.method !== "GET") return stop(c, "Signed out", "Your session ended.", 403);
      return c.redirect(`${base}/sign-in?back=${encodeURIComponent(c.req.path)}`);
    }
    c.set("me" as never, { pid: s.pid, csrf: s.csrf } as never);
    if (c.req.method === "POST") {
      const form = await c.req.parseBody();
      if (form.csrf !== s.csrf) return shell(c, { title: "Expired", body: `<p class="lead">This form has expired. Go back and try again.</p>`, status: 403 });
      c.set("form" as never, form as never);
    }
    return next();
  });
}

export const session = (c: Context) => c.get("me" as never) as unknown as Me;
export const formOf = (c: Context) => (c.get("form" as never) ?? {}) as unknown as Record<string, string>;
export const csrfField = (c: Context) => `<input type="hidden" name="csrf" value="${esc(session(c).csrf)}">`;
