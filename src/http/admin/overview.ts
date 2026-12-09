import type { Hono } from "hono";
import { personState } from "../../directory.js";
import { esc, flash, plural, ago } from "../ui.js";
import { describe, namesFor } from "./describe.js";
import { admin, adminPage, type AdminDeps } from "./index.js";

export function overview(app: Hono, { directory, feed, upstreamName }: AdminDeps) {
  app.get("/admin/", async (c) => {
    const a = admin(c);
    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    const [people, roles, products, domains, today, names, adminsId] = await Promise.all([
      directory.people(a.org_id),
      directory.roles(a.org_id),
      feed.products(a.org_id),
      directory.domains(a.org_id),
      directory.auditLog(a.org_id, { newestFirst: true, since: midnight, hideSignIns: true, limit: 20 }),
      namesFor(directory, feed, a.org_id),
      directory.adminsRole(a.org_id),
    ]);
    const others = (await directory.holdersOf(adminsId)).filter((p) => p.id !== a.id).map((p) => p.email);
    const count = (s: string) => people.filter((p) => personState(p) === s).length;
    const byDirectory = roles.filter((r) => r.source === "directory").length;

    const needs: string[] = [];
    for (const p of products.filter((p) => p.waiting > 0 && p.last_error))
      needs.push(
        `<li><a href="/admin/products#p-${esc(p.id)}">${esc(p.name)}</a> is not taking changes. ${plural(p.waiting, "change")} waiting. Last error: <code>${esc(p.last_error)}</code></li>`,
      );
    for (const d of domains.claims)
      needs.push(`<li><a href="/admin/sign-in-settings">${esc(d.domain)}</a> is waiting for its DNS record.</li>`);
    if (!domains.verified.length)
      needs.push(`<li>No verified domain yet, so nobody can be added. <a href="/admin/sign-in-settings">Add a domain</a>.</li>`);

    return adminPage(
      c,
      "Overview",
      `${flash(c)}
<p class="lead">You're an admin because you hold ${esc(a.org_name)}'s <a href="/admin/roles/${esc(adminsId)}">Admins</a> role.${
        others.length ? ` So ${others.length === 1 ? "does" : "do"} ${esc(others.join(", "))}.` : " Nobody else does yet."
      }</p>
<section class="note" aria-labelledby="needs">
  <h2 class="note-title" id="needs">Needs you</h2>
  ${needs.length ? `<ul class="stack">${needs.join("")}</ul>` : "<p>Nothing needs you. Every change has reached every product.</p>"}
</section>
<div class="stats">
  <div><span class="stat-value">${count("Active")}</span> people <a href="/admin/people">${count("Invited")} invited</a></div>
  <div><span class="stat-value">${roles.length}</span> roles · ${byDirectory} from the directory, ${roles.length - byDirectory} by hand</div>
  <div><span class="stat-value">${esc(upstreamName ?? "None")}</span> company sign-in</div>
  <div><span class="stat-value">${products.length}</span> ${products.length === 1 ? "product" : "products"}</div>
</div>
<section class="stack" aria-labelledby="today">
  <h2 class="section-title" id="today">What changed today</h2>
  ${
    today.length
      ? `<div class="scroll"><table class="table">
    <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th></tr></thead>
    <tbody>${today.map((e) => `<tr><td>${ago(e.at)}</td><td>${esc(names.actor(e.actor))}</td><td>${esc(describe(e, names))}</td></tr>`).join("")}</tbody>
  </table></div>`
      : `<p class="muted">Nothing yet today.</p>`
  }
  <p><a class="link-more" href="/admin/log">Everything that changed</a></p>
</section>`,
    );
  });
}
