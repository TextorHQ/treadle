import { Hono, type Context } from "hono";
import type { Db } from "../db/index.js";
import { Refused, type Directory } from "../directory.js";
import { readSecret } from "../oidc/keys.js";
import type { Sealer } from "../seal.js";
import { csrfField, formOf, ownSignIn, session } from "./own-sign-in.js";
import { act, esc, flash, shell, when } from "./ui.js";

export interface InstanceFacts {
  issuer: string;
  database: "Postgres" | "Embedded";
  /** Company sign-in, such as "WorkOS", when there is one. */
  upstreamName?: string;
  directorySync: boolean;
  /** The products set in TREADLE_CLIENTS. */
  clients: { client_id: string; client_name?: string; redirect_uris: readonly string[] }[];
}

/**
 * The instance page: for whoever runs this Treadle, the people who hold the home organization's
 * Operators role. It shows how this Treadle is set up and lets them add organizations.
 * It never shows who is in an organization or what roles they hold.
 */
export function instanceApp(opts: InstanceFacts & { db: Db; sealer: Sealer; directory: Directory; clientSecret: string; sessionKey: string; fetcher?: typeof fetch }) {
  const { directory } = opts;
  const app = new Hono();
  ownSignIn(app, { ...opts, base: "/instance" });

  app.use("/instance/*", async (c, next) => {
    if (!(await directory.isOperator(session(c).pid)))
      return shell(c, {
        title: "Operators only",
        body: `<p class="lead">You don't hold the Operators role, so this page is closed to you.</p><p><a href="/account/">Your account</a></p>`,
        status: 403,
      });
    return next();
  });

  const page = async (c: Context, body: string) => {
    const me = (await directory.person(session(c).pid))!;
    return shell(c, {
      title: "This Treadle",
      kicker: "Instance",
      body,
      home: "/instance/",
      nav: [
        { href: "/instance/", label: "Instance", current: true },
        { href: "/admin/", label: "Admin" },
        { href: "/account/", label: "Your account" },
      ],
      user: { email: me.email, csrf: session(c).csrf, signOut: "/instance/sign-out" },
    });
  };

  app.get("/instance/", async (c) => {
    const [orgs, keys] = await Promise.all([
      directory.orgs(),
      Promise.all(
        ["jwk.rs256", "jwk.es256"].map(async (name) => {
          const jwk = await readSecret<{ kid: string; alg: string }>(opts.db, opts.sealer, name);
          const [row] = await opts.db.query<{ created_at: string }>("select created_at from secret where name = $1", [name]);
          return jwk && row ? { kid: jwk.kid, alg: jwk.alg, created_at: row.created_at } : undefined;
        }),
      ).then((all) => all.filter((k) => k !== undefined)),
    ]);
    return page(
      c,
      `${flash(c)}
<dl class="facts">
  <div><dt>Issuer</dt><dd><code>${esc(opts.issuer)}</code></dd></div>
  <div><dt>Discovery</dt><dd><a href="/.well-known/openid-configuration"><code>/.well-known/openid-configuration</code></a></dd></div>
  <div><dt>Database</dt><dd>${opts.database === "Postgres" ? "Postgres" : "Embedded (PGlite), in DATA_DIR"}</dd></div>
</dl>
<section class="stack" aria-labelledby="keys">
  <h2 class="section-title" id="keys">Signing keys</h2>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">Key id</th><th scope="col">Algorithm</th><th scope="col">Made</th></tr></thead>
    <tbody>${keys.map((k) => `<tr><td><code>${esc(k.kid)}</code></td><td>${esc(k.alg)}</td><td>${when(k.created_at)}</td></tr>`).join("")}</tbody>
  </table></div>
  <p class="muted">Products fetch the public halves from <a href="/jwks"><code>/jwks</code></a>. The private halves are sealed in the database.</p>
</section>
<section class="stack" aria-labelledby="plugins">
  <h2 class="section-title" id="plugins">Plug-ins</h2>
  <dl class="facts">
    <div><dt>Company sign-in</dt><dd>${opts.upstreamName ? `${esc(opts.upstreamName)} <span class="tag" data-state="active">On</span>` : `<span class="tag">Off</span> Set WORKOS_CLIENT_ID and WORKOS_API_KEY to turn it on.`}</dd></div>
    <div><dt>Directory</dt><dd>${opts.directorySync ? `WorkOS Directory Sync <span class="tag" data-state="active">On</span>` : `<span class="tag">Off</span>`}</dd></div>
    <div><dt>Email codes</dt><dd><span class="tag">Not built yet</span></dd></div>
  </dl>
</section>
<section class="stack" aria-labelledby="products">
  <h2 class="section-title" id="products">Products that sign people in</h2>
  ${
    opts.clients.length
      ? `<div class="scroll"><table class="table">
    <thead><tr><th scope="col">Product</th><th scope="col">Client id</th><th scope="col">Returns to</th></tr></thead>
    <tbody>${opts.clients
      .map((cl) => `<tr><td>${esc(cl.client_name ?? cl.client_id)}</td><td><code>${esc(cl.client_id)}</code></td><td>${cl.redirect_uris.map((u) => `<code>${esc(u)}</code>`).join("<br>")}</td></tr>`)
      .join("")}</tbody>
  </table></div>`
      : `<p class="muted">None yet.</p>`
  }
  <p class="muted">Set in TREADLE_CLIENTS. Change it and restart to add a product.</p>
</section>
<section class="stack" aria-labelledby="orgs">
  <h2 class="section-title" id="orgs">Organizations</h2>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">Organization</th><th scope="col">Domains</th><th scope="col" class="num">People</th><th scope="col" class="num">Products</th><th scope="col">Made</th></tr></thead>
    <tbody>${orgs
      .map(
        (o) =>
          `<tr><td>${esc(o.name)}${o.home ? ' <span class="tag">Home</span>' : ""}</td><td>${esc(o.domains.join(", "))}</td><td class="num">${o.people}</td><td class="num">${o.products}</td><td>${when(o.created_at)}</td></tr>`,
      )
      .join("")}</tbody>
  </table></div>
  <p class="muted">You see counts only. Who is in an organization, and what they hold, is for its own admins.</p>
  <form method="post" action="/instance/orgs" class="stack">${csrfField(c)}
    <h3>Add an organization</h3>
    <div class="field"><label class="field-label" for="name">Name</label><input class="input" id="name" name="name" required maxlength="120"></div>
    <div class="field"><label class="field-label" for="domain">Domain</label><input class="input" id="domain" name="domain" required placeholder="acme.com">
    <p class="field-hint">Check that the organization owns it first. Treadle trusts it from now on.</p></div>
    <div class="field"><label class="field-label" for="admin">First admin's email</label><input class="input" id="admin" name="admin" type="email" required></div>
    ${opts.upstreamName ? `<div class="field"><label class="field-label" for="workos">${esc(opts.upstreamName)} organization id</label><input class="input" id="workos" name="workos" placeholder="org_…"><p class="field-hint">Optional. Links the company's sign-in.</p></div>` : ""}
    <p><button class="button" type="submit">Add organization</button></p>
  </form>
</section>`,
    );
  });

  app.post("/instance/orgs", (c) =>
    act(c, "/instance/", async () => {
      const f = formOf(c);
      const s = {
        name: String(f.name ?? "").trim(),
        domain: String(f.domain ?? "").trim().toLowerCase(),
        admin: String(f.admin ?? "").trim(),
        workos: String(f.workos ?? "").trim() || undefined,
      };
      if (!s.name || !s.domain || !/^[^@\s]+@[^@\s]+$/.test(s.admin)) throw new Refused("an organization needs a name, a domain and a first admin");
      if (!s.admin.toLowerCase().endsWith(`@${s.domain}`)) throw new Refused(`the first admin's email must be on ${s.domain}`);
      await directory.setUpOrg(s, session(c).pid);
      return `Added ${s.name}. ${s.admin} is its admin and can sign in at /admin.`;
    }),
  );

  return app;
}
