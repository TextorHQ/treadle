import { readFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context, Env, Hono } from "hono";
import { Refused } from "../directory.js";

/** Escapes text for HTML. Every value a page shows goes through this. */
export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** A time as people read it, in UTC, inside a <time> element. */
export const when = (t: string | Date | null | undefined) => {
  if (!t) return "never";
  const d = new Date(t);
  return `<time datetime="${d.toISOString()}">${d.toISOString().slice(0, 16).replace("T", " ")} UTC</time>`;
};

/** How long ago, in rough words: "just now", "4 min ago", "3 h ago", "2 days ago". */
export const ago = (t: string | Date | null | undefined, now = Date.now()) => {
  if (!t) return "never";
  const s = Math.max(0, (now - new Date(t).getTime()) / 1000);
  const words =
    s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} days ago`;
  return `<time datetime="${new Date(t).toISOString()}" title="${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC">${words}</time>`;
};

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const loomRoot = dirname(dirname(fileURLToPath(import.meta.resolve("@textorhq/loom"))));
const publicDir = join(dirname(fileURLToPath(import.meta.url)), "public");

/** Loom's styles and faces, and Treadle's mark, at /assets/. */
export function assets<E extends Env>(app: Hono<E>) {
  app.get("/assets/loom/*", async (c) => {
    const rel = normalize(c.req.path.slice("/assets/loom/".length));
    if (!/^(css|dist|fonts)\/[\w./-]+\.(css|woff2)$/.test(rel) || rel.includes("..")) return c.notFound();
    const body = await readFile(join(loomRoot, rel)).catch(() => undefined);
    if (!body) return c.notFound();
    const type = rel.endsWith(".css") ? "text/css; charset=utf-8" : "font/woff2";
    return c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=3600" });
  });
  app.get("/assets/:file{(mark|favicon)\\.svg}", async (c) => {
    const body = await readFile(join(publicDir, c.req.param("file")));
    return c.body(body, 200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=3600" });
  });
}

export interface Shell {
  title: string;
  body: string;
  /** A small line over the title, such as the organization's name. */
  kicker?: string;
  /** Places in the top bar, with the current one marked. */
  nav?: { href: string; label: string; current?: boolean }[];
  /** Who is signed in, and where their sign-out form posts. */
  user?: { email: string; csrf: string; signOut: string };
  home?: string;
  status?: number;
}

/** One page in the Textor brand: Loom's styles, Treadle's mark, text on paper. */
export function shell(c: Context, s: Shell) {
  return c.html(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(s.title)} · Treadle</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/loom/css/loom.css">
<style>td form,li form{margin:0;display:inline} .row{display:flex;flex-wrap:wrap;gap:var(--space-3) var(--space-5);align-items:end} .row>.field{flex:1 1 14rem}</style>
</head><body>
<a class="skip" href="#main">Skip to content</a>
<header class="nav-bar container">
  <a class="nav-bar-home" href="${esc(s.home ?? "/account")}"><img src="/assets/mark.svg" alt="Treadle" width="32" height="32"></a>
  ${
    s.nav
      ? `<nav aria-label="Main"><ul>${s.nav
          .map((n) => `<li><a href="${esc(n.href)}"${n.current ? ' aria-current="page"' : ""}>${esc(n.label)}</a></li>`)
          .join("")}</ul></nav>`
      : ""
  }
  ${
    s.user
      ? `<form method="post" action="${esc(s.user.signOut)}"><input type="hidden" name="csrf" value="${esc(s.user.csrf)}"><span class="muted">${esc(s.user.email)}</span> <button class="button-quiet" type="submit">Sign out</button></form>`
      : ""
  }
</header>
<main id="main" class="container"><div class="column stack">
<div class="page-head">${s.kicker ? `<p class="kicker">${esc(s.kicker)}</p>` : ""}<h1 class="page-title">${esc(s.title)}</h1></div>
${s.body}
</div></main></body></html>`,
    (s.status ?? 200) as 200,
  );
}

/** The ok or bad line an action left in the address. */
export const flash = (c: Context) => {
  const ok = c.req.query("ok");
  const bad = c.req.query("bad");
  if (ok) return `<p class="message message-ok" role="status">${esc(ok)}</p>`;
  if (bad) return `<p class="message message-bad" role="alert">${esc(bad)}</p>`;
  return "";
};

/** Runs an action and goes back with what happened, or why it was refused. */
export const act = async (c: Context, back: string | (() => string), fn: () => Promise<string | { ok: string; to: string }>) => {
  const to = () => (typeof back === "string" ? back : back());
  const join = (url: string, k: string, v: string) => `${url}${url.includes("?") ? "&" : "?"}${k}=${encodeURIComponent(v)}`;
  try {
    const said = await fn();
    return typeof said === "string" ? c.redirect(join(to(), "ok", said)) : c.redirect(join(said.to, "ok", said.ok));
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    return c.redirect(join(to(), "bad", err.message));
  }
};
