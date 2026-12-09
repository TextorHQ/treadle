import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { Refused, type Directory } from "../directory.js";
import type { ScimFeed } from "../scim/feed.js";

export const ADMIN_CLIENT_ID = "treadle-admin";
const SESSION = "treadle_admin";
const FLOW = "treadle_admin_flow";
const SESSION_HOURS = 8;

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const loomRoot = dirname(dirname(fileURLToPath(import.meta.resolve("@textorhq/loom"))));
const publicDir = join(dirname(fileURLToPath(import.meta.url)), "public");

interface Session {
  pid: string;
  exp: number;
  csrf: string;
}

/**
 * The admin pages: people, roles, products and the audit log for one organization.
 * They sign in through Treadle's own OpenID Connect provider, like any product, and only a person
 * who holds their organization's Admins role at the moment of each request gets in.
 */
export function adminApp(opts: {
  issuer: string;
  directory: Directory;
  feed: ScimFeed;
  clientSecret: string;
  sessionKey: string;
  /** How the admin pages reach the token endpoint. Defaults to fetch on the issuer. */
  fetcher?: typeof fetch;
}) {
  const { directory, feed } = opts;
  const fetcher = opts.fetcher ?? fetch;
  const secure = opts.issuer.startsWith("https:");
  const redirectUri = new URL("/admin/callback", opts.issuer).toString();
  const app = new Hono();

  const sign = (value: string) => createHmac("sha256", opts.sessionKey).update(value).digest("base64url");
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
  const cookie = { httpOnly: true, secure, sameSite: "Lax" as const, path: "/admin" };

  // Loom's styles and faces, and Treadle's mark.
  app.get("/admin/assets/loom/*", async (c) => {
    const rel = normalize(c.req.path.slice("/admin/assets/loom/".length));
    if (!/^(css|dist|fonts)\/[\w./-]+\.(css|woff2)$/.test(rel) || rel.includes("..")) return c.notFound();
    const body = await readFile(join(loomRoot, rel)).catch(() => undefined);
    if (!body) return c.notFound();
    const type = rel.endsWith(".css") ? "text/css; charset=utf-8" : "font/woff2";
    return c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=3600" });
  });
  app.get("/admin/assets/:file{(mark|favicon)\\.svg}", async (c) => {
    const body = await readFile(join(publicDir, c.req.param("file")));
    return c.body(body, 200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=3600" });
  });

  // Signing in: a code flow with PKCE against Treadle itself.
  app.get("/admin/sign-in", (c) => {
    const flow = { state: randomBytes(16).toString("base64url"), verifier: randomBytes(32).toString("base64url") };
    const nonce = randomBytes(16).toString("base64url");
    setCookie(c, FLOW, pack({ ...flow, nonce, exp: Date.now() + 10 * 60_000 }), { ...cookie, maxAge: 600 });
    const q = new URLSearchParams({
      client_id: ADMIN_CLIENT_ID,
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

  app.get("/admin/callback", async (c) => {
    const flow = unpack<{ state: string; verifier: string; nonce: string; exp: number }>(getCookie(c, FLOW));
    deleteCookie(c, FLOW, cookie);
    const q = new URL(c.req.url).searchParams;
    if (!flow || flow.exp < Date.now() || q.get("state") !== flow.state)
      return page(c, "Sign-in expired", `<p class="lead">That sign-in took too long. <a href="/admin/sign-in">Sign in again</a>.</p>`, 400);
    if (q.get("error"))
      return page(c, "Not signed in", `<p class="lead">${esc(q.get("error_description") ?? q.get("error"))}</p><p><a href="/admin/sign-in">Try again</a></p>`, 403);
    const res = await fetcher(new URL("/token", opts.issuer), {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${ADMIN_CLIENT_ID}:${opts.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: q.get("code") ?? "",
        redirect_uri: redirectUri,
        code_verifier: flow.verifier,
      }),
    });
    if (!res.ok) return page(c, "Not signed in", `<p class="lead">The sign-in could not be finished.</p>`, 403);
    // The token came straight from Treadle's own token endpoint, so its payload can be read as is.
    const { id_token } = (await res.json()) as { id_token: string };
    const claims = JSON.parse(Buffer.from(id_token.split(".")[1]!, "base64url").toString()) as {
      sub: string;
      nonce?: string;
      aud: string;
    };
    if (claims.nonce !== flow.nonce || claims.aud !== ADMIN_CLIENT_ID)
      return page(c, "Not signed in", `<p class="lead">The sign-in could not be finished.</p>`, 403);
    const session: Session = {
      pid: claims.sub,
      exp: Date.now() + SESSION_HOURS * 3600_000,
      csrf: randomBytes(16).toString("base64url"),
    };
    setCookie(c, SESSION, pack(session), { ...cookie, maxAge: SESSION_HOURS * 3600 });
    return c.redirect("/admin");
  });

  // Everything else needs an admin, checked on every request.
  app.use("/admin/*", async (c, next) => {
    if (c.req.path.startsWith("/admin/assets/")) return next();
    const s = unpack<Session>(getCookie(c, SESSION));
    if (!s || s.exp < Date.now()) return c.redirect("/admin/sign-in");
    if (!(await directory.isAdmin(s.pid)))
      return page(c, "Admins only", `<p class="lead">You don't hold your organization's Admins role, so these pages are closed to you.</p>`, 403);
    const me = (await directory.person(s.pid))!;
    c.set("me" as never, { ...me, csrf: s.csrf } as never);
    if (c.req.method === "POST") {
      const form = await c.req.parseBody();
      if (form.csrf !== s.csrf) return page(c, "Expired", `<p class="lead">This form has expired. Go back and try again.</p>`, 403);
      c.set("form" as never, form as never);
    }
    return next();
  });
  app.get("/admin", (c) => c.redirect("/admin/"));

  const me = (c: Context) => c.get("me" as never) as unknown as { id: string; org_id: string; org_name: string; email: string; csrf: string };
  const form = (c: Context) => c.get("form" as never) as unknown as Record<string, string>;
  const csrf = (c: Context) => `<input type="hidden" name="csrf" value="${esc(me(c).csrf)}">`;
  const actorName = async (orgId: string) => {
    const names = new Map((await directory.people(orgId)).map((p) => [p.id, p.email]));
    return (a: string) => names.get(a) ?? (a.startsWith("directory:") ? "Directory" : a === "system" ? "Treadle" : a);
  };

  /** Runs an admin action and comes back with what happened, or why it was refused. */
  const act = async (c: Context, back: string, fn: () => Promise<string>) => {
    try {
      const said = await fn();
      return c.redirect(`${back}?ok=${encodeURIComponent(said)}`);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return c.redirect(`${back}?bad=${encodeURIComponent(err.message)}`);
    }
  };
  const flash = (c: Context) => {
    const ok = c.req.query("ok");
    const bad = c.req.query("bad");
    if (ok) return `<p class="message message-ok" role="status">${esc(ok)}</p>`;
    if (bad) return `<p class="message message-bad" role="alert">${esc(bad)}</p>`;
    return "";
  };

  app.get("/admin/", async (c) => {
    const m = me(c);
    const [people, roles, pending, log, who] = await Promise.all([
      directory.people(m.org_id),
      directory.roles(m.org_id),
      feed.pending(m.org_id),
      directory.auditLog(m.org_id, { newestFirst: true, limit: 30 }),
      actorName(m.org_id),
    ]);
    const products = await feed.products(m.org_id);
    return page(
      c,
      m.org_name,
      `${flash(c)}
<section class="stack" aria-labelledby="roles">
  <h2 class="section-title" id="roles">Roles</h2>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">Role</th><th scope="col">Kept by</th><th scope="col" class="num">Holders</th></tr></thead>
    <tbody>${roles
      .map(
        (r) =>
          `<tr><td><a href="/admin/roles/${esc(r.id)}">${esc(r.label)}</a></td><td>${r.source === "directory" ? "Directory" : "Admins"}</td><td class="num">${r.holders}</td></tr>`,
      )
      .join("")}</tbody>
  </table></div>
  <form method="post" action="/admin/roles" class="stack">${csrf(c)}
    <div class="field"><label class="field-label" for="label">New role</label>
    <input class="input" id="label" name="label" required maxlength="80"></div>
    <p><button class="button" type="submit">Add role</button></p>
  </form>
</section>
<section class="stack" aria-labelledby="people">
  <h2 class="section-title" id="people">People</h2>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col">Roles</th><th scope="col">State</th><th scope="col"><span class="visually-hidden">Action</span></th></tr></thead>
    <tbody>${people
      .map(
        (p) =>
          `<tr><td>${esc(p.email)}</td><td>${esc(p.name)}</td><td>${esc(p.roles.join(", "))}</td><td>${p.active ? "Active" : "Deactivated"}</td><td>${
            p.active && p.id !== m.id
              ? `<form method="post" action="/admin/people/${esc(p.id)}/deactivate">${csrf(c)}<button class="button-quiet" type="submit">Deactivate</button></form>`
              : ""
          }</td></tr>`,
      )
      .join("")}</tbody>
  </table></div>
  <form method="post" action="/admin/people" class="stack">${csrf(c)}
    <div class="field"><label class="field-label" for="email">Add a person by work email</label>
    <input class="input" id="email" name="email" type="email" required>
    <p class="field-hint">They can hold roles before they first sign in. Only emails on your verified domains.</p></div>
    <p><button class="button" type="submit">Add person</button></p>
  </form>
</section>
<section class="stack" aria-labelledby="products">
  <h2 class="section-title" id="products">Products</h2>
  ${
    products.length
      ? `<div class="scroll"><table class="table"><thead><tr><th scope="col">Product</th><th scope="col">SCIM address</th></tr></thead><tbody>${products
          .map((p) => `<tr><td>${esc(p.name)}</td><td><code>${esc(p.scim_url)}</code></td></tr>`)
          .join("")}</tbody></table></div>`
      : `<p class="muted">No products yet. Add one to start sending it who holds which role.</p>`
  }
  ${
    pending.length
      ? `<p class="message message-bad" role="status">${pending.length} change${pending.length === 1 ? " has" : "s have"} not reached a product yet. Last error: ${esc(pending[0]!.last_error ?? "none yet")}</p>`
      : products.length
        ? `<p class="muted">Every change has reached every product.</p>`
        : ""
  }
  <form method="post" action="/admin/products" class="stack">${csrf(c)}
    <div class="field"><label class="field-label" for="pname">Product name</label><input class="input" id="pname" name="name" required></div>
    <div class="field"><label class="field-label" for="purl">SCIM address</label><input class="input" id="purl" name="scim_url" type="url" required placeholder="https://mordant.example.com/scim/v2"></div>
    <div class="field"><label class="field-label" for="ptoken">SCIM token</label><input class="input" id="ptoken" name="scim_token" type="password" required autocomplete="off">
    <p class="field-hint">The product makes this token. Treadle keeps it to send changes.</p></div>
    <p><button class="button" type="submit">Add product</button></p>
  </form>
</section>
<section class="stack" aria-labelledby="log">
  <h2 class="section-title" id="log">What changed</h2>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th></tr></thead>
    <tbody>${log
      .map((l) => `<tr><td>${esc(new Date(l.at).toISOString().slice(0, 16).replace("T", " "))} UTC</td><td>${esc(who(l.actor))}</td><td>${esc(l.action)}</td></tr>`)
      .join("")}</tbody>
  </table></div>
</section>`,
    );
  });

  app.get("/admin/roles/:id", async (c) => {
    const m = me(c);
    const role = await directory.role(c.req.param("id"));
    if (!role || role.org_id !== m.org_id) return c.redirect(`/admin/?bad=${encodeURIComponent(c.req.query("bad") ?? "no such role")}`);
    const people = await directory.people(m.org_id);
    const holders = new Set(await directory.holders(role.id));
    const local = role.source === "local";
    const others = people.filter((p) => p.active && !holders.has(p.id));
    return page(
      c,
      role.label,
      `${flash(c)}
<p class="lead">${
        role.admins
          ? "Whoever holds this role runs Treadle for your organization. It always keeps at least one holder."
          : local
            ? "Admins choose who holds this role."
            : "Your company's directory decides who holds this role. Change it there."
      }</p>
<section class="stack" aria-labelledby="holders">
  <h2 class="section-title" id="holders">Holders</h2>
  ${
    holders.size
      ? `<div class="scroll"><table class="table"><thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col"><span class="visually-hidden">Action</span></th></tr></thead><tbody>${people
          .filter((p) => holders.has(p.id))
          .map(
            (p) =>
              `<tr><td>${esc(p.email)}</td><td>${esc(p.name)}</td><td>${
                local
                  ? `<form method="post" action="/admin/roles/${esc(role.id)}/revoke">${csrf(c)}<input type="hidden" name="person" value="${esc(p.id)}"><button class="button-quiet" type="submit">Remove</button></form>`
                  : ""
              }</td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : `<p class="muted">Nobody holds this role.</p>`
  }
  ${
    local && others.length
      ? `<form method="post" action="/admin/roles/${esc(role.id)}/grant" class="stack">${csrf(c)}
    <div class="field"><label class="field-label" for="person">Give this role to</label>
    <select class="select" id="person" name="person">${others.map((p) => `<option value="${esc(p.id)}">${esc(p.email)}</option>`).join("")}</select></div>
    <p><button class="button" type="submit">Give role</button></p></form>`
      : ""
  }
</section>
${
  local
    ? `<section class="stack" aria-labelledby="change">
  <h2 class="section-title" id="change">Change</h2>
  <form method="post" action="/admin/roles/${esc(role.id)}/rename" class="stack">${csrf(c)}
    <div class="field"><label class="field-label" for="label">Name</label>
    <input class="input" id="label" name="label" value="${esc(role.label)}" required maxlength="80">
    <p class="field-hint">Products see the new name. Nobody gains or loses the role.</p></div>
    <p><button class="button" type="submit">Rename</button></p>
  </form>
  ${
    role.admins
      ? ""
      : `<form method="post" action="/admin/roles/${esc(role.id)}/delete">${csrf(c)}
    <p class="muted">Deleting takes the role from everyone, at once, in every product. Its name can be used again, but it will be a new role.</p>
    <p><button class="button-quiet" type="submit">Delete role</button></p></form>`
  }
</section>`
    : ""
}
<p><a href="/admin/">Back to ${esc(m.org_name)}</a></p>`,
    );
  });

  const ownRole = async (c: Context) => {
    const role = await directory.role(c.req.param("id")!);
    if (!role || role.org_id !== me(c).org_id) throw new Refused("no such role");
    return role;
  };
  const ownPerson = async (c: Context, id: string) => {
    const p = await directory.person(id);
    if (!p || p.org_id !== me(c).org_id) throw new Refused("no such person");
    return p;
  };

  app.post("/admin/roles", (c) =>
    act(c, "/admin/", async () => {
      const label = String(form(c).label ?? "").trim();
      if (!label) throw new Refused("a role needs a name");
      await directory.createRole(me(c).org_id, label, me(c).id);
      return `Added ${label}.`;
    }),
  );
  app.post("/admin/roles/:id/grant", (c) =>
    act(c, `/admin/roles/${c.req.param("id")}`, async () => {
      const role = await ownRole(c);
      const p = await ownPerson(c, form(c).person ?? "");
      await directory.grant(role.id, p.id, me(c).id);
      return `${p.email} now holds ${role.label}.`;
    }),
  );
  app.post("/admin/roles/:id/revoke", (c) =>
    act(c, `/admin/roles/${c.req.param("id")}`, async () => {
      const role = await ownRole(c);
      const p = await ownPerson(c, form(c).person ?? "");
      await directory.revoke(role.id, p.id, me(c).id);
      return `${p.email} no longer holds ${role.label}.`;
    }),
  );
  app.post("/admin/roles/:id/rename", (c) =>
    act(c, `/admin/roles/${c.req.param("id")}`, async () => {
      const role = await ownRole(c);
      const label = String(form(c).label ?? "").trim();
      if (!label) throw new Refused("a role needs a name");
      await directory.renameRole(role.id, label, me(c).id);
      return `Renamed to ${label}.`;
    }),
  );
  app.post("/admin/roles/:id/delete", async (c) => {
    try {
      const role = await ownRole(c);
      await directory.deleteRole(role.id, me(c).id);
      return c.redirect(`/admin/?ok=${encodeURIComponent(`Deleted ${role.label}.`)}`);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return c.redirect(`/admin/roles/${c.req.param("id")}?bad=${encodeURIComponent(err.message)}`);
    }
  });
  app.post("/admin/people", (c) =>
    act(c, "/admin/", async () => {
      const email = String(form(c).email ?? "").trim();
      await directory.invite(me(c).org_id, email, me(c).id);
      return `Added ${email}.`;
    }),
  );
  app.post("/admin/people/:id/deactivate", (c) =>
    act(c, "/admin/", async () => {
      const p = await ownPerson(c, c.req.param("id"));
      await directory.deactivate(p.id, me(c).id);
      return `Deactivated ${p.email}. They hold no role and cannot sign in.`;
    }),
  );
  app.post("/admin/products", (c) =>
    act(c, "/admin/", async () => {
      const f = form(c);
      const name = String(f.name ?? "").trim();
      let url: URL;
      try {
        url = new URL(String(f.scim_url ?? ""));
      } catch {
        throw new Refused("the SCIM address is not a web address");
      }
      if (secure && url.protocol !== "https:") throw new Refused("the SCIM address must use https");
      if (!name || !f.scim_token) throw new Refused("a product needs a name and a token");
      await feed.addProduct(me(c).org_id, { name, scimUrl: url.toString(), scimToken: String(f.scim_token) }, me(c).id);
      return `Added ${name}. Treadle is sending it every role now.`;
    }),
  );
  app.post("/admin/sign-out", (c) => {
    deleteCookie(c, SESSION, cookie);
    return page(c, "Signed out", `<p class="lead">You're signed out of the admin pages.</p>`);
  });

  /** One page in the Textor brand: Loom's styles, Treadle's mark, text on paper. */
  function page(c: Context, title: string, body: string, status = 200) {
    const m = c.get("me" as never) as unknown as { email: string; csrf: string } | undefined;
    return c.html(
      `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · Treadle</title>
<link rel="icon" href="/admin/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/admin/assets/loom/css/loom.css">
<style>.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)} td form{margin:0}</style>
</head><body>
<a class="skip" href="#main">Skip to content</a>
<header class="nav-bar container">
  <a class="nav-bar-home" href="/admin/"><img src="/admin/assets/mark.svg" alt="Treadle" width="32" height="32"></a>
  ${
    m
      ? `<ul><li><a href="/admin/" aria-current="page">Admin</a></li></ul>
  <form method="post" action="/admin/sign-out" style="margin-left:auto"><input type="hidden" name="csrf" value="${esc(m.csrf)}"><span class="muted">${esc(m.email)}</span> <button class="button-quiet" type="submit">Sign out</button></form>`
      : ""
  }
</header>
<main id="main" class="container"><div class="column stack">
<div class="page-head"><h1 class="page-title">${esc(title)}</h1></div>
${body}
</div></main></body></html>`,
      status as 200,
    );
  }

  return app;
}
