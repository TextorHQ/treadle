import { Hono, type Context } from "hono";
import type { Directory, TxtLookup } from "../../directory.js";
import type { LogoutFeed } from "../../oidc/logout.js";
import type { ScimFeed } from "../../scim/feed.js";
import { ownSignIn, session } from "../own-sign-in.js";
import { shell } from "../ui.js";
import { log } from "./log.js";
import { overview } from "./overview.js";
import { people } from "./people.js";
import { products } from "./products.js";
import { roles } from "./roles.js";
import { signInSettings } from "./sign-in.js";

export interface Admin {
  id: string;
  org_id: string;
  org_name: string;
  email: string;
  csrf: string;
}

export interface AdminDeps {
  directory: Directory;
  feed: ScimFeed;
  logout: LogoutFeed;
  /** Product names by client id. */
  clientNames: Map<string, string>;
  /** Looks up DNS TXT records, to prove a domain. */
  lookup: TxtLookup;
  /** The company sign-in this server has, such as "WorkOS", or undefined. */
  upstreamName?: string;
  /** True when this server pulls directories from WorkOS. */
  directorySync: boolean;
  /** True when product addresses must use https. */
  secure: boolean;
}

const NAV = [
  ["/admin/", "Overview"],
  ["/admin/people", "People"],
  ["/admin/roles", "Roles"],
  ["/admin/sign-in-settings", "Sign-in"],
  ["/admin/products", "Products"],
  ["/admin/log", "What changed"],
] as const;

export const admin = (c: Context) => c.get("admin" as never) as unknown as Admin;

/** An admin page: the organization's name over the title, and the admin places in the top bar. */
export function adminPage(c: Context, title: string, body: string, status = 200) {
  const a = admin(c);
  const path = c.req.path;
  return shell(c, {
    title,
    kicker: `${a.org_name} · admin`,
    body,
    status,
    home: "/admin/",
    nav: NAV.map(([href, label]) => ({
      href,
      label,
      current: href === "/admin/" ? path === "/admin/" : path === href || path.startsWith(`${href}/`),
    })),
    user: { email: a.email, csrf: a.csrf, signOut: "/admin/sign-out" },
  });
}

/**
 * The admin pages: people, roles, sign-in, products and the audit log for one organization.
 * They sign in through Treadle's own OpenID Connect provider, like any product, and only a person
 * who holds their organization's Admins role at the moment of each request gets in.
 */
export function adminApp(opts: AdminDeps & { issuer: string; clientSecret: string; sessionKey: string; fetcher?: typeof fetch }) {
  const app = new Hono();
  ownSignIn(app, { ...opts, base: "/admin" });
  app.use("/admin/*", async (c, next) => {
    const me = session(c);
    if (!(await opts.directory.isAdmin(me.pid)))
      return shell(c, {
        title: "Admins only",
        body: `<p class="lead">You don't hold your organization's Admins role, so these pages are closed to you.</p><p><a href="/account/">Your account</a></p>`,
        status: 403,
      });
    const p = (await opts.directory.person(me.pid))!;
    c.set("admin" as never, { id: p.id, org_id: p.org_id, org_name: p.org_name, email: p.email, csrf: me.csrf } as never);
    return next();
  });
  overview(app, opts);
  people(app, opts);
  roles(app, opts);
  signInSettings(app, opts);
  products(app, opts);
  log(app, opts);
  return app;
}
