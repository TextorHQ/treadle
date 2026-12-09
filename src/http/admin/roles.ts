import type { Context, Hono } from "hono";
import { Refused } from "../../directory.js";
import { csrfField, formOf } from "../own-sign-in.js";
import { act, ago, esc, flash, when } from "../ui.js";
import { namesFor } from "./describe.js";
import { admin, adminPage, type AdminDeps } from "./index.js";

export function roles(app: Hono, { directory, feed }: AdminDeps) {
  app.get("/admin/roles", async (c) => {
    const a = admin(c);
    const all = await directory.roles(a.org_id);
    return adminPage(
      c,
      "Roles",
      `${flash(c)}
<p class="lead">A role is a flat list of people. Products decide what each role may do. Treadle only says who holds it.</p>
<div class="scroll"><table class="table">
  <thead><tr><th scope="col">Role</th><th scope="col">Kept by</th><th scope="col" class="num">Holders</th></tr></thead>
  <tbody>${all
    .map(
      (r) =>
        `<tr><td><a href="/admin/roles/${esc(r.id)}">${esc(r.label)}</a></td><td>${r.source === "directory" ? "Directory" : "Admins"}</td><td class="num">${r.holders}</td></tr>`,
    )
    .join("")}</tbody>
</table></div>
<form method="post" action="/admin/roles" class="row">${csrfField(c)}
  <div class="field"><label class="field-label" for="label">New role</label>
  <input class="input" id="label" name="label" required maxlength="80"></div>
  <p><button class="button" type="submit">Add role</button></p>
</form>`,
    );
  });

  app.get("/admin/roles/:id", async (c) => {
    const a = admin(c);
    const role = (await directory.roles(a.org_id)).find((r) => r.id === c.req.param("id"));
    if (!role) return c.redirect(`/admin/roles?bad=${encodeURIComponent("no such role")}`);
    const [holders, people, status, names] = await Promise.all([
      directory.holdersOf(role.id),
      directory.people(a.org_id),
      feed.subjectStatus(a.org_id, role.id),
      namesFor(directory, feed, a.org_id),
    ]);
    const local = role.source === "local";
    const others = people.filter((p) => p.active && !holders.some((h) => h.id === p.id));
    const base = `/admin/roles/${esc(role.id)}`;
    return adminPage(
      c,
      role.label,
      `${flash(c)}
<p class="lead">${
        role.admins
          ? "Whoever holds this role runs Treadle for your organization. It always keeps at least one holder."
          : role.operators
            ? "Whoever holds this role runs this Treadle itself, for every organization on it. It always keeps at least one holder."
            : local
            ? "Admins choose who holds this role."
            : "Your company's directory decides who holds this role. Change it there."
      }</p>
<dl class="facts">
  <div><dt>Kept by</dt><dd>${local ? "Admins, by hand" : `Directory group <code>${esc(role.directory_group_id)}</code>`}</dd></div>
  <div><dt>Role id</dt><dd><code>${esc(role.id)}</code> <span class="muted">Products see this id. It never changes, even when the name does.</span></dd></div>
  ${status
    .map(
      (s) =>
        `<div><dt>In ${esc(s.product)}</dt><dd>${s.waiting ? `<strong>Pending</strong>${s.last_error ? ` · <code>${esc(s.last_error)}</code>` : ""}` : s.reached ? `Reached ${ago(s.reached)}` : "Up to date"}</dd></div>`,
    )
    .join("")}
</dl>
<section class="stack" aria-labelledby="holders">
  <h2 class="section-title" id="holders">Holders</h2>
  ${
    holders.length
      ? `<div class="scroll"><table class="table"><thead><tr><th scope="col">Person</th><th scope="col">Since</th><th scope="col">Given by</th><th scope="col"><span class="visually-hidden">Action</span></th></tr></thead><tbody>${holders
          .map(
            (p) =>
              `<tr><td><a href="/admin/people/${esc(p.id)}">${esc(p.email)}</a></td><td>${when(p.since)}</td><td>${esc(p.given_by ? names.actor(p.given_by) : "")}</td><td>${
                local
                  ? `<form method="post" action="${base}/revoke">${csrfField(c)}<input type="hidden" name="person" value="${esc(p.id)}"><button class="button-quiet" type="submit">Take away</button></form>`
                  : ""
              }</td></tr>`,
          )
          .join("")}</tbody></table></div>`
      : `<p class="muted">Nobody holds this role.</p>`
  }
  ${
    local && others.length
      ? `<form method="post" action="${base}/grant" class="row">${csrfField(c)}
    <div class="field"><label class="field-label" for="person">Give this role to</label>
    <select class="select input" id="person" name="person">${others.map((p) => `<option value="${esc(p.id)}">${esc(p.email)}</option>`).join("")}</select></div>
    <p><button class="button" type="submit">Give role</button></p></form>`
      : ""
  }
</section>
${
  local
    ? `<section class="stack" aria-labelledby="change">
  <h2 class="section-title" id="change">Change</h2>
  <form method="post" action="${base}/rename" class="row">${csrfField(c)}
    <div class="field"><label class="field-label" for="label">Name</label>
    <input class="input" id="label" name="label" value="${esc(role.label)}" required maxlength="80">
    <p class="field-hint">Products see the new name. Nobody gains or loses the role.</p></div>
    <p><button class="button" type="submit">Rename</button></p>
  </form>
  ${
    role.admins || role.operators
      ? ""
      : `<details class="disclosure disclosure-danger"><summary>Delete this role</summary>
    <form method="post" action="${base}/delete" class="stack">${csrfField(c)}
    <p>Deleting takes the role from everyone, at once, in every product. Its name can be used again, but it will be a new role.</p>
    <p><button class="button" type="submit">Delete ${esc(role.label)}</button></p></form></details>`
  }
</section>`
    : ""
}`,
    );
  });

  const ownRole = async (c: Context) => {
    const role = await directory.role(c.req.param("id")!);
    if (!role || role.org_id !== admin(c).org_id) throw new Refused("no such role");
    return role;
  };
  const ownPerson = async (c: Context) => {
    const p = await directory.person(formOf(c).person ?? "");
    if (!p || p.org_id !== admin(c).org_id) throw new Refused("no such person");
    return p;
  };
  const back = (c: Context) => `/admin/roles/${encodeURIComponent(c.req.param("id")!)}`;

  app.post("/admin/roles", (c) =>
    act(c, "/admin/roles", async () => {
      const label = String(formOf(c).label ?? "").trim();
      if (!label) throw new Refused("a role needs a name");
      const r = await directory.createRole(admin(c).org_id, label, admin(c).id);
      return { ok: `Added ${label}.`, to: `/admin/roles/${r.id}` };
    }),
  );
  app.post("/admin/roles/:id/grant", (c) =>
    act(c, back(c), async () => {
      const [role, p] = [await ownRole(c), await ownPerson(c)];
      await directory.grant(role.id, p.id, admin(c).id);
      return `${p.email} now holds ${role.label}.`;
    }),
  );
  app.post("/admin/roles/:id/revoke", (c) =>
    act(c, back(c), async () => {
      const [role, p] = [await ownRole(c), await ownPerson(c)];
      await directory.revoke(role.id, p.id, admin(c).id);
      return `${p.email} no longer holds ${role.label}.`;
    }),
  );
  app.post("/admin/roles/:id/rename", (c) =>
    act(c, back(c), async () => {
      const role = await ownRole(c);
      const label = String(formOf(c).label ?? "").trim();
      if (!label) throw new Refused("a role needs a name");
      await directory.renameRole(role.id, label, admin(c).id);
      return `Renamed to ${label}.`;
    }),
  );
  app.post("/admin/roles/:id/delete", (c) =>
    act(c, back(c), async () => {
      const role = await ownRole(c);
      await directory.deleteRole(role.id, admin(c).id);
      return { ok: `Deleted ${role.label}.`, to: "/admin/roles" };
    }),
  );
}
