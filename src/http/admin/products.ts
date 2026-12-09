import type { Context, Hono } from "hono";
import { Refused } from "../../directory.js";
import { csrfField, formOf } from "../own-sign-in.js";
import { act, ago, esc, flash, when } from "../ui.js";
import { admin, adminPage, type AdminDeps } from "./index.js";

/** The products an organization feeds, and whether each is taking changes. */
export function products(app: Hono, { feed, secure }: AdminDeps) {
  app.get("/admin/products", async (c) => {
    const a = admin(c);
    const all = await feed.products(a.org_id);
    return adminPage(
      c,
      "Products",
      `${flash(c)}
<p class="lead">Products sign people in through Treadle and learn who holds which role over SCIM. Each change goes out within a minute.</p>
${all
  .map(
    (p) => `<section class="stack" id="p-${esc(p.id)}" aria-labelledby="h-${esc(p.id)}">
  <h2 class="section-title" id="h-${esc(p.id)}">${esc(p.name)} ${p.waiting && p.last_error ? `<span class="tag">Not reached</span>` : `<span class="tag" data-state="active">Up to date</span>`}</h2>
  ${p.waiting && p.last_error ? `<p class="message message-bad" role="status">${p.waiting} ${p.waiting === 1 ? "change has" : "changes have"} not reached ${esc(p.name)}. Last error: ${esc(p.last_error)}</p>` : ""}
  <dl class="facts">
    <div><dt>SCIM address</dt><dd><code>${esc(p.scim_url)}</code></dd></div>
    <div><dt>Sent</dt><dd>${p.people} people, ${p.roles} roles</dd></div>
    <div><dt>Last push</dt><dd>${ago(p.last_push)}</dd></div>
    <div><dt>Connected</dt><dd>${when(p.created_at)}</dd></div>
  </dl>
  <div class="row">
    <form method="post" action="/admin/products/${esc(p.id)}/resend">${csrfField(c)}<button class="button-quiet" type="submit">Send every role again</button></form>
  </div>
  <details class="disclosure"><summary>Replace the token</summary>
    <form method="post" action="/admin/products/${esc(p.id)}/token" class="row">${csrfField(c)}
      <div class="field"><label class="field-label" for="t-${esc(p.id)}">New SCIM token</label>
      <input class="input" id="t-${esc(p.id)}" name="scim_token" type="password" required autocomplete="off" minlength="16">
      <p class="field-hint">Make a new token in ${esc(p.name)}, paste it here, then revoke the old one there.</p></div>
      <p><button class="button" type="submit">Replace</button></p>
    </form>
  </details>
</section>`,
  )
  .join("") || `<div class="empty"><p class="empty-title">No products yet</p><p>Connect one to start sending it who holds which role.</p></div>`}
<section class="stack" aria-labelledby="add">
  <h2 class="section-title" id="add">Connect a product</h2>
  <form method="post" action="/admin/products" class="stack">${csrfField(c)}
    <div class="field"><label class="field-label" for="pname">Product name</label><input class="input" id="pname" name="name" required></div>
    <div class="field"><label class="field-label" for="purl">SCIM address</label><input class="input" id="purl" name="scim_url" type="url" required placeholder="https://mordant.example.com/scim/v2"></div>
    <div class="field"><label class="field-label" for="ptoken">SCIM token</label><input class="input" id="ptoken" name="scim_token" type="password" required autocomplete="off" minlength="16">
    <p class="field-hint">The product makes this token. Treadle keeps it to send changes and never shows it again.</p></div>
    <p><button class="button" type="submit">Connect</button></p>
  </form>
</section>`,
    );
  });

  const owned = async (c: Context) => {
    const p = (await feed.products(admin(c).org_id)).find((x) => x.id === c.req.param("id"));
    if (!p) throw new Refused("no such product");
    return p;
  };

  app.post("/admin/products", (c) =>
    act(c, "/admin/products", async () => {
      const f = formOf(c);
      const name = String(f.name ?? "").trim();
      let url: URL;
      try {
        url = new URL(String(f.scim_url ?? ""));
      } catch {
        throw new Refused("the SCIM address is not a web address");
      }
      if (secure && url.protocol !== "https:") throw new Refused("the SCIM address must use https");
      if (!name || !f.scim_token) throw new Refused("a product needs a name and a token");
      await feed.addProduct(admin(c).org_id, { name, scimUrl: url.toString(), scimToken: String(f.scim_token) }, admin(c).id);
      return `Connected ${name}. Treadle is sending it every role now.`;
    }),
  );
  app.post("/admin/products/:id/token", (c) =>
    act(c, "/admin/products", async () => {
      const p = await owned(c);
      const token = String(formOf(c).scim_token ?? "");
      if (token.length < 16) throw new Refused("that token is too short");
      await feed.replaceToken(admin(c).org_id, p.id, token, admin(c).id);
      return `Replaced the token for ${p.name}. Waiting changes go out now.`;
    }),
  );
  app.post("/admin/products/:id/resend", (c) =>
    act(c, "/admin/products", async () => {
      const p = await owned(c);
      await feed.resend(admin(c).org_id, p.id, admin(c).id);
      return `Sending every role to ${p.name} again.`;
    }),
  );
}
