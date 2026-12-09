import type { Hono } from "hono";
import { Refused } from "../../directory.js";
import { csrfField, formOf } from "../own-sign-in.js";
import { act, ago, esc, flash, when } from "../ui.js";
import { admin, adminPage, type AdminDeps } from "./index.js";

/** Domains, company sign-in and the directory: what decides who can get in. */
export function signInSettings(app: Hono, { directory, lookup, upstreamName, directorySync }: AdminDeps) {
  app.get("/admin/sign-in-settings", async (c) => {
    const a = admin(c);
    const [domains, org, roles] = await Promise.all([directory.domains(a.org_id), directory.org(a.org_id), directory.roles(a.org_id)]);
    const fed = roles.filter((r) => r.source === "directory");
    return adminPage(
      c,
      "Sign-in and directory",
      `${flash(c)}
<section class="stack" aria-labelledby="domains">
  <h2 class="section-title" id="domains">Domains</h2>
  <p>People with an email on a verified domain can be added and can sign in. Nobody else can.</p>
  ${
    domains.verified.length
      ? `<ul class="stack">${domains.verified.map((d) => `<li><strong>${esc(d.domain)}</strong> <span class="tag">Verified</span> <span class="muted">${when(d.verified_at)}</span></li>`).join("")}</ul>`
      : `<p class="muted">No verified domain yet.</p>`
  }
  ${domains.claims
    .map(
      (d) => `<div class="note"><p class="note-title">${esc(d.domain)} is waiting</p>
    <p>Add this TXT record to ${esc(d.domain)}'s DNS, then check:</p>
    <p><code>${esc(d.token)}</code></p>
    <p class="muted">Last checked ${ago(d.checked_at)}.</p>
    <form method="post" action="/admin/sign-in-settings/check">${csrfField(c)}<input type="hidden" name="domain" value="${esc(d.domain)}"><button class="button" type="submit">Check now</button></form></div>`,
    )
    .join("")}
  <form method="post" action="/admin/sign-in-settings/domains" class="row">${csrfField(c)}
    <div class="field"><label class="field-label" for="domain">Add a domain</label>
    <input class="input" id="domain" name="domain" required placeholder="acme.com"></div>
    <p><button class="button" type="submit">Add domain</button></p>
  </form>
</section>
<section class="stack" aria-labelledby="company">
  <h2 class="section-title" id="company">Company sign-in</h2>
  ${
    !upstreamName
      ? `<p>This Treadle has no company sign-in set up. Ask whoever runs it to add one.</p>`
      : org?.workos_org_id
        ? `<p>People sign in through your company's provider, by way of ${esc(upstreamName)}. Treadle never sees their password.</p>
  <p><a class="button-quiet" href="/admin/sign-in">Test sign-in</a></p>`
        : `<p>${esc(upstreamName)} is ready on this Treadle, but your organization is not linked to it yet. Ask whoever runs this Treadle to link it.</p>`
  }
</section>
<section class="stack" aria-labelledby="directory">
  <h2 class="section-title" id="directory">Directory</h2>
  ${
    directorySync
      ? `<p>Groups in your company's directory feed roles here. Change who is in a group there, and Treadle follows within a minute.</p>`
      : `<p>This Treadle does not read a directory. Admins keep every role by hand.</p>`
  }
  ${
    fed.length
      ? `<div class="scroll"><table class="table"><thead><tr><th scope="col">Directory group</th><th scope="col">Role</th><th scope="col" class="num">Holders</th></tr></thead><tbody>${fed
          .map((r) => `<tr><td><code>${esc(r.directory_group_id)}</code></td><td><a href="/admin/roles/${esc(r.id)}">${esc(r.label)}</a></td><td class="num">${r.holders}</td></tr>`)
          .join("")}</tbody></table></div>`
      : ""
  }
  <p class="muted">If the directory goes away or a group is deleted, its roles hold nobody until someone puts it right. Treadle never guesses.</p>
</section>`,
    );
  });

  app.post("/admin/sign-in-settings/domains", (c) =>
    act(c, "/admin/sign-in-settings", async () => {
      const { domain } = await directory.claimDomain(admin(c).org_id, String(formOf(c).domain ?? ""), admin(c).id);
      return `Add the TXT record below to ${domain}, then check.`;
    }),
  );
  app.post("/admin/sign-in-settings/check", (c) =>
    act(c, "/admin/sign-in-settings", async () => {
      const domain = String(formOf(c).domain ?? "");
      const ok = await directory.checkDomain(admin(c).org_id, domain, admin(c).id, lookup);
      if (!ok) throw new Refused(`the TXT record is not on ${domain} yet. DNS can take a while; check again soon`);
      return `${domain} is verified.`;
    }),
  );
}
