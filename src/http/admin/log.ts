import type { Context, Hono } from "hono";
import type { AuditFilter } from "../../directory.js";
import { esc } from "../ui.js";
import { describe, KINDS, namesFor } from "./describe.js";
import { admin, adminPage, type AdminDeps } from "./index.js";

const SPANS = [
  ["1", "Today"],
  ["7", "7 days"],
  ["30", "30 days"],
  ["all", "All time"],
] as const;

/** Reads the log's filters from the address. */
function filterOf(c: Context): { filter: AuditFilter; q: Record<string, string> } {
  const q = { who: c.req.query("who") ?? "", kind: c.req.query("kind") ?? "", span: c.req.query("span") ?? "7", signins: c.req.query("signins") ?? "" };
  const filter: AuditFilter = { newestFirst: true, limit: 2000, hideSignIns: q.signins !== "1" };
  if (q.who === "directory") filter.actorPrefix = "directory:";
  else if (q.who === "system") filter.actor = "system";
  else if (/^[0-9a-f-]{36}$/.test(q.who)) filter.actor = q.who;
  const kind = KINDS.find(([k]) => k === q.kind);
  if (kind) filter.action = kind[0];
  if (q.span !== "all") {
    const days = Number(q.span) || 7;
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - (days - 1));
    filter.since = since;
  }
  return { filter, q };
}

/** One CSV cell. A leading = + - @ gets a quote mark, so a spreadsheet never runs it as a formula. */
export const csvCell = (v: string) => {
  const safe = /^[=+\-@]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** What changed: every grant, removal, sign-in and sync, with who did it. */
export function log(app: Hono, { directory, feed }: AdminDeps) {
  app.get("/admin/log", async (c) => {
    const a = admin(c);
    const { filter, q } = filterOf(c);
    const [entries, names, people] = await Promise.all([
      directory.auditLog(a.org_id, filter),
      namesFor(directory, feed, a.org_id),
      directory.people(a.org_id),
    ]);
    const days = new Map<string, typeof entries>();
    for (const e of entries) {
      const day = new Date(e.at).toISOString().slice(0, 10);
      days.set(day, [...(days.get(day) ?? []), e]);
    }
    const query = new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
    const opt = (value: string, label: string, current: string) =>
      `<option value="${esc(value)}"${value === current ? " selected" : ""}>${esc(label)}</option>`;
    return adminPage(
      c,
      "What changed",
      `<p class="lead">Every grant, removal and sync, with who did it. Nothing here is ever changed or deleted.</p>
<form method="get" action="/admin/log" class="row">
  <div class="field"><label class="field-label" for="who">Who</label><select class="select input" id="who" name="who">
    ${opt("", "Anyone", q.who!)}${opt("directory", "Directory", q.who!)}${opt("system", "Treadle", q.who!)}
    ${people.map((p) => opt(p.id, p.email, q.who!)).join("")}
  </select></div>
  <div class="field"><label class="field-label" for="kind">What</label><select class="select input" id="kind" name="kind">
    ${opt("", "Everything", q.kind!)}${KINDS.map(([k, l]) => opt(k, l, q.kind!)).join("")}
  </select></div>
  <div class="field"><label class="field-label" for="span">When</label><select class="select input" id="span" name="span">
    ${SPANS.map(([k, l]) => opt(k, l, q.span!)).join("")}
  </select></div>
  <div class="field"><label><input type="checkbox" name="signins" value="1"${q.signins === "1" ? " checked" : ""}> Show sign-ins</label></div>
  <p><button class="button-quiet" type="submit">Show</button></p>
</form>
<p>Download this view: <a href="/admin/log.csv?${esc(query)}">CSV</a> · <a href="/admin/log.json?${esc(query)}">JSON</a></p>
${
  entries.length
    ? [...days]
        .map(
          ([day, list]) => `<section class="stack" aria-labelledby="d-${day}">
  <h2 class="section-title" id="d-${day}">${day}</h2>
  <div class="scroll"><table class="table">
    <thead><tr><th scope="col">Time</th><th scope="col">Who</th><th scope="col">What</th></tr></thead>
    <tbody>${list
      .map((e) => `<tr><td><time datetime="${new Date(e.at).toISOString()}">${new Date(e.at).toISOString().slice(11, 16)} UTC</time></td><td>${esc(names.actor(e.actor))}</td><td>${esc(describe(e, names))}</td></tr>`)
      .join("")}</tbody>
  </table></div>
</section>`,
        )
        .join("")
    : `<p class="muted">Nothing matches.</p>`
}`,
    );
  });

  const download = (ext: "csv" | "json") => async (c: Context) => {
    const a = admin(c);
    const { filter } = filterOf(c);
    filter.limit = 100_000;
    const [entries, names] = await Promise.all([directory.auditLog(a.org_id, filter), namesFor(directory, feed, a.org_id)]);
    const rows = entries.map((e) => ({
      at: new Date(e.at).toISOString(),
      actor: e.actor,
      actor_name: names.actor(e.actor),
      action: e.action,
      subject: e.subject,
      what: describe(e, names),
      detail: e.detail,
    }));
    const file = `treadle-log-${new Date().toISOString().slice(0, 10)}`;
    if (ext === "json")
      return c.body(JSON.stringify(rows, null, 2), 200, {
        "content-type": "application/json",
        "content-disposition": `attachment; filename="${file}.json"`,
      });
    const head = ["at", "actor", "actor_name", "action", "subject", "what", "detail"];
    const csv = [head.join(","), ...rows.map((r) => [r.at, r.actor, r.actor_name, r.action, r.subject, r.what, JSON.stringify(r.detail)].map(csvCell).join(","))].join("\r\n");
    return c.body(`${csv}\r\n`, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${file}.csv"` });
  };
  app.get("/admin/log.csv", download("csv"));
  app.get("/admin/log.json", download("json"));
}
