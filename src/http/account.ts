import { Hono, type Context } from "hono";
import type { Directory } from "../directory.js";
import type { ScimFeed } from "../scim/feed.js";
import { describe, namesFor } from "./admin/describe.js";
import { csrfField, ownSignIn, session } from "./own-sign-in.js";
import { act, ago, esc, flash, shell, when } from "./ui.js";

/** Your account: what Treadle holds about the person signed in, and what products learn from it. */
export function accountApp(opts: {
  issuer: string;
  directory: Directory;
  feed: ScimFeed;
  clientSecret: string;
  sessionKey: string;
  fetcher?: typeof fetch;
}) {
  const { directory, feed } = opts;
  const app = new Hono();
  ownSignIn(app, { ...opts, base: "/account" });

  const me = async (c: Context) => {
    const p = await directory.person(session(c).pid);
    if (!p?.active) return undefined;
    return p;
  };
  const page = async (c: Context, title: string, body: string) => {
    const p = (await me(c))!;
    const isAdmin = await directory.isAdmin(p.id);
    return shell(c, {
      title,
      kicker: p.org_name,
      body,
      nav: [{ href: "/account/", label: "Your account", current: true }, ...(isAdmin ? [{ href: "/admin/", label: "Admin" }] : [])],
      user: { email: p.email, csrf: session(c).csrf, signOut: "/account/sign-out" },
    });
  };

  app.use("/account/*", async (c, next) => {
    if (!(await me(c)))
      return shell(c, { title: "Deactivated", body: `<p class="lead">Your account has been deactivated. Ask your organization's admins.</p>`, status: 403 });
    return next();
  });

  app.get("/account/", async (c) => {
    const p = (await me(c))!;
    const [held, products, sessions, history, names, emailVerified] = await Promise.all([
      directory.heldRoles(p.id),
      feed.products(p.org_id),
      directory.sessions(p.id),
      directory.auditLog(p.org_id, { about: p.id, newestFirst: true, limit: 20, hideSignIns: true }),
      namesFor(directory, feed, p.org_id),
      directory.emailVerified(p.org_id, p.email),
    ]);
    return page(
      c,
      p.name ?? p.email,
      `${flash(c)}
<dl class="facts">
  <div><dt>Email</dt><dd>${esc(p.email)}${emailVerified ? "" : ` <span class="muted">not on a verified domain</span>`}</dd></div>
  <div><dt>Organization</dt><dd>${esc(p.org_name)}</dd></div>
  <div><dt>Member since</dt><dd>${when(p.created_at)}</dd></div>
  <div><dt>Your id</dt><dd><code>${esc(p.id)}</code> <span class="muted">Products know you by this. It never changes.</span></dd></div>
</dl>
<section class="stack" aria-labelledby="roles">
  <h2 class="section-title" id="roles">Your roles</h2>
  ${
    held.length
      ? `<div class="scroll"><table class="table">
    <thead><tr><th scope="col">Role</th><th scope="col">Given by</th><th scope="col">Since</th></tr></thead>
    <tbody>${held
      .map((r) => `<tr><td>${esc(r.label)}</td><td>${r.source === "directory" ? "Your company's directory" : esc(r.given_by ? names.actor(r.given_by) : "Admins")}</td><td>${when(r.since)}</td></tr>`)
      .join("")}</tbody>
  </table></div>`
      : `<p class="muted">You hold no role. Ask your admins if you need one.</p>`
  }
  <p class="muted">Each product decides what a role lets you do there.</p>
</section>
<section class="stack" aria-labelledby="products">
  <h2 class="section-title" id="products">Products that know your roles</h2>
  ${products.length ? `<ul class="stack">${products.map((x) => `<li>${esc(x.name)}</li>`).join("")}</ul>` : `<p class="muted">None yet.</p>`}
</section>
<section class="stack" aria-labelledby="sessions">
  <h2 class="section-title" id="sessions">Where you're signed in</h2>
  ${
    sessions.length
      ? `<ul class="stack">${sessions.map((s) => `<li>Since ${when(s.since)}, until ${when(s.expires)}</li>`).join("")}</ul>
  <form method="post" action="/account/sign-out-everywhere">${csrfField(c)}<button class="button-quiet" type="submit">Sign out everywhere</button></form>`
      : `<p class="muted">No open sessions.</p>`
  }
</section>
<section class="stack" aria-labelledby="history">
  <h2 class="section-title" id="history">What changed for you</h2>
  ${
    history.length
      ? `<ul class="stack">${history.map((e) => `<li>${ago(e.at)} · ${esc(names.actor(e.actor))}: ${esc(describe(e, names))}</li>`).join("")}</ul>`
      : `<p class="muted">Nothing yet.</p>`
  }
  <p><a href="/account/data.json">Download everything Treadle holds about you</a></p>
</section>`,
    );
  });

  app.get("/account/data.json", async (c) => {
    const p = (await me(c))!;
    const [held, sessions, history, names] = await Promise.all([
      directory.heldRoles(p.id),
      directory.sessions(p.id),
      directory.auditLog(p.org_id, { about: p.id }),
      namesFor(directory, feed, p.org_id),
    ]);
    const data = {
      person: { id: p.id, email: p.email, name: p.name, organization: p.org_name, member_since: p.created_at, last_sign_in: p.last_sign_in_at },
      roles: held.map((r) => ({ id: r.id, label: r.label, since: r.since, kept_by: r.source })),
      sessions: sessions.map((s) => ({ since: s.since, until: s.expires })),
      history: history.map((e) => ({ at: e.at, who: names.actor(e.actor), what: describe(e, names) })),
    };
    return c.body(JSON.stringify(data, null, 2), 200, {
      "content-type": "application/json",
      "content-disposition": 'attachment; filename="treadle-account.json"',
    });
  });

  app.post("/account/sign-out-everywhere", (c) =>
    act(c, "/account/", async () => {
      await directory.endSessions(session(c).pid, session(c).pid);
      return "You're signed out everywhere. Products ask you to sign in again when your current session with them ends.";
    }),
  );

  return app;
}
