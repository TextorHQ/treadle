import type { Context, Hono } from "hono";
import { personState, Refused } from "../../directory.js";
import { csrfField, formOf } from "../own-sign-in.js";
import { act, ago, esc, flash, when } from "../ui.js";
import { describe, namesFor } from "./describe.js";
import { admin, adminPage, type AdminDeps } from "./index.js";

const STATES = ["Active", "Invited", "Deactivated"] as const;

export function people(app: Hono, { directory, feed, logout, clientNames }: AdminDeps) {
  app.get("/admin/people", async (c) => {
    const a = admin(c);
    const all = await directory.people(a.org_id);
    const state = STATES.find((s) => s === c.req.query("state"));
    const find = (c.req.query("q") ?? "").trim().toLowerCase();
    const shown = all.filter(
      (p) => (!state || personState(p) === state) && (!find || p.email.toLowerCase().includes(find) || (p.name ?? "").toLowerCase().includes(find)),
    );
    const link = (s?: string) => `/admin/people${s ? `?state=${s}` : ""}`;
    return adminPage(
      c,
      "People",
      `${flash(c)}
<form method="post" action="/admin/people" class="row">${csrfField(c)}
  <div class="field"><label class="field-label" for="email">Invite by work email</label>
  <input class="input" id="email" name="email" type="email" required>
  <p class="field-hint">They can hold roles before they first sign in. Only emails on your verified domains.</p></div>
  <p><button class="button" type="submit">Invite</button></p>
</form>
<nav class="filters" aria-label="Show">
  <a href="${link()}"${!state ? ' aria-current="true"' : ""}>All ${all.length}</a>
  ${STATES.map((s) => `<a href="${link(s)}"${state === s ? ' aria-current="true"' : ""}>${s} ${all.filter((p) => personState(p) === s).length}</a>`).join("")}
</nav>
<form method="get" action="/admin/people" class="row" role="search">
  ${state ? `<input type="hidden" name="state" value="${state}">` : ""}
  <div class="field"><label class="field-label" for="q">Find</label><input class="input" id="q" name="q" type="search" value="${esc(find)}" placeholder="Name or email"></div>
  <p><button class="button-quiet" type="submit">Find</button></p>
</form>
${
  shown.length
    ? `<div class="scroll"><table class="table">
  <thead><tr><th scope="col">Person</th><th scope="col">Roles</th><th scope="col">State</th><th scope="col">Last signed in</th></tr></thead>
  <tbody>${shown
    .map(
      (p) =>
        `<tr><td><a href="/admin/people/${esc(p.id)}">${esc(p.name ?? p.email)}</a>${p.name ? `<br><span class="muted">${esc(p.email)}</span>` : ""}</td><td>${esc(p.roles.join(", ") || "None")}</td><td><span class="tag">${personState(p)}</span></td><td>${ago(p.last_sign_in_at)}</td></tr>`,
    )
    .join("")}</tbody>
</table></div>`
    : `<p class="muted">Nobody matches.</p>`
}`,
    );
  });

  app.get("/admin/people/:id", async (c) => {
    const a = admin(c);
    const p = await directory.person(c.req.param("id"));
    if (!p || p.org_id !== a.org_id) return c.redirect(`/admin/people?bad=${encodeURIComponent("no such person")}`);
    const [held, roles, status, logouts, sessions, history, names] = await Promise.all([
      directory.heldRoles(p.id),
      directory.roles(a.org_id),
      feed.subjectStatus(a.org_id, p.id),
      logout.status(p.id),
      directory.sessions(p.id),
      directory.auditLog(a.org_id, { about: p.id, newestFirst: true, limit: 20 }),
      namesFor(directory, feed, a.org_id),
    ]);
    const giveable = roles.filter((r) => r.source === "local" && !held.some((h) => h.id === r.id));
    const base = `/admin/people/${esc(p.id)}`;
    return adminPage(
      c,
      p.name ?? p.email,
      `${flash(c)}
<dl class="facts">
  <div><dt>Email</dt><dd>${esc(p.email)}</dd></div>
  <div><dt>State</dt><dd><span class="tag">${personState(p)}</span></dd></div>
  <div><dt>Signs in with</dt><dd>${p.idp_subject ? (p.idp_subject.startsWith("email:") ? "A code sent by email" : "Company sign-in") : "Not yet"}</dd></div>
  <div><dt>Member since</dt><dd>${when(p.created_at)}</dd></div>
  <div><dt>Last signed in</dt><dd>${ago(p.last_sign_in_at)}</dd></div>
  <div><dt>Treadle id</dt><dd><code>${esc(p.id)}</code> <span class="muted">Products see this as the person's id.</span></dd></div>
</dl>
<section class="stack" aria-labelledby="roles">
  <h2 class="section-title" id="roles">Roles</h2>
  ${
    held.length
      ? `<div class="scroll"><table class="table">
    <thead><tr><th scope="col">Role</th><th scope="col">Kept by</th><th scope="col">Since</th><th scope="col"><span class="visually-hidden">Action</span></th></tr></thead>
    <tbody>${held
      .map(
        (r) =>
          `<tr><td><a href="/admin/roles/${esc(r.id)}">${esc(r.label)}</a></td><td>${r.source === "directory" ? "Directory" : `Admins${r.given_by ? ` · given by ${esc(names.actor(r.given_by))}` : ""}`}</td><td>${when(r.since)}</td><td>${
            r.source === "local"
              ? `<form method="post" action="${base}/revoke">${csrfField(c)}<input type="hidden" name="role" value="${esc(r.id)}"><button class="button-quiet" type="submit">Take away</button></form>`
              : `<span class="muted">Change in the directory</span>`
          }</td></tr>`,
      )
      .join("")}</tbody>
  </table></div>`
      : `<p class="muted">Holds no role.</p>`
  }
  ${
    p.active && giveable.length
      ? `<form method="post" action="${base}/grant" class="row">${csrfField(c)}
    <div class="field"><label class="field-label" for="role">Give a role</label>
    <select class="select input" id="role" name="role">${giveable.map((r) => `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join("")}</select></div>
    <p><button class="button" type="submit">Give role</button></p></form>`
      : ""
  }
</section>
${
  status.length
    ? `<section class="stack" aria-labelledby="products">
  <h2 class="section-title" id="products">In products</h2>
  <ul class="stack">${status
    .map((s) => `<li>${esc(s.product)}: ${s.waiting ? `<strong>Pending</strong>${s.last_error ? ` · <code>${esc(s.last_error)}</code>` : ""}` : s.reached ? `Reached ${ago(s.reached)}` : "Up to date"}</li>`)
    .join("")}</ul>
</section>`
    : ""
}
<section class="stack" aria-labelledby="sessions">
  <h2 class="section-title" id="sessions">Signed in</h2>
  ${
    sessions.length
      ? `<ul class="stack">${sessions.map((s) => `<li>Since ${when(s.since)}, until ${when(s.expires)}</li>`).join("")}</ul>
  <form method="post" action="${base}/sign-out">${csrfField(c)}<button class="button-quiet" type="submit">Sign out everywhere</button></form>`
      : `<p class="muted">No open sessions.</p>`
  }
  ${
    logouts.length
      ? `<ul class="stack">${logouts
          .map((l) => {
            const name = esc(clientNames.get(l.client_id) ?? l.client_id);
            const err = l.last_error ? ` · <code>${esc(l.last_error)}</code>` : "";
            return `<li>${name}: ${l.gave_up ? `<strong>Failed</strong>, gave up after a day${err}` : l.waiting ? `<strong>Waiting</strong>${err}` : `Told to end their sessions ${ago(l.reached)}`}</li>`;
          })
          .join("")}</ul>`
      : ""
  }
</section>
<section class="stack" aria-labelledby="history">
  <h2 class="section-title" id="history">What changed</h2>
  ${
    history.length
      ? `<ul class="stack">${history.map((e) => `<li>${ago(e.at)} · ${esc(names.actor(e.actor))}: ${esc(describe(e, names))}</li>`).join("")}</ul>`
      : `<p class="muted">Nothing yet.</p>`
  }
</section>
${
  p.active && p.id !== a.id
    ? `<details class="disclosure disclosure-danger"><summary>Deactivate</summary>
  <form method="post" action="${base}/deactivate" class="stack">${csrfField(c)}
    <p>They lose every role, in every product, and every session ends at once. Their id is never reused.</p>
    <p><button class="button" type="submit">Deactivate ${esc(p.email)}</button></p>
  </form></details>`
    : ""
}`,
    );
  });

  const own = async (c: Context) => {
    const p = await directory.person(c.req.param("id")!);
    if (!p || p.org_id !== admin(c).org_id) throw new Refused("no such person");
    return p;
  };
  const ownRole = async (c: Context) => {
    const r = await directory.role(formOf(c).role ?? "");
    if (!r || r.org_id !== admin(c).org_id) throw new Refused("no such role");
    return r;
  };
  const back = (c: Context) => `/admin/people/${encodeURIComponent(c.req.param("id")!)}`;

  app.post("/admin/people", (c) =>
    act(c, "/admin/people", async () => {
      const email = String(formOf(c).email ?? "").trim();
      const id = await directory.invite(admin(c).org_id, email, admin(c).id);
      return { ok: `Invited ${email}.`, to: `/admin/people/${id}` };
    }),
  );
  app.post("/admin/people/:id/grant", (c) =>
    act(c, back(c), async () => {
      const [p, r] = [await own(c), await ownRole(c)];
      await directory.grant(r.id, p.id, admin(c).id);
      return `${p.email} now holds ${r.label}.`;
    }),
  );
  app.post("/admin/people/:id/revoke", (c) =>
    act(c, back(c), async () => {
      const [p, r] = [await own(c), await ownRole(c)];
      await directory.revoke(r.id, p.id, admin(c).id);
      return `${p.email} no longer holds ${r.label}.`;
    }),
  );
  app.post("/admin/people/:id/sign-out", (c) =>
    act(c, back(c), async () => {
      const p = await own(c);
      await directory.endSessions(p.id, admin(c).id);
      return `${p.email} is signed out everywhere.`;
    }),
  );
  app.post("/admin/people/:id/deactivate", (c) =>
    act(c, back(c), async () => {
      const p = await own(c);
      await directory.deactivate(p.id, admin(c).id);
      return `Deactivated ${p.email}. They hold no role and cannot sign in.`;
    }),
  );
}
