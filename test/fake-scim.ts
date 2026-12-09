import { Hono } from "hono";

type Res = Record<string, unknown> & { id: string; externalId?: string };

/**
 * A small SCIM server that behaves like a product: Users and Groups, `externalId eq` filters,
 * and PATCH written the way Treadle, Okta and Entra write it.
 */
export function fakeScim(token = "product-token") {
  const users = new Map<string, Res>();
  const groups = new Map<string, Res>();
  let next = 1;
  let failNext = 0;
  const app = new Hono();

  app.use("*", async (c, n) => {
    if (c.req.header("authorization") !== `Bearer ${token}`) return c.json({ status: "401" }, 401);
    if (failNext > 0) {
      failNext--;
      return c.json({ status: "503" }, 503);
    }
    await n();
  });

  for (const [name, store] of [
    ["Users", users],
    ["Groups", groups],
  ] as const) {
    app.get(`/${name}`, (c) => {
      const m = /^externalId eq "(.+)"$/.exec(c.req.query("filter") ?? "");
      const hits = [...store.values()].filter((r) => !m || r.externalId === m[1]);
      return c.json({ totalResults: hits.length, Resources: hits });
    });
    app.get(`/${name}/:id`, (c) => {
      const r = store.get(c.req.param("id"));
      return r ? c.json(r) : c.json({ status: "404" }, 404);
    });
    app.post(`/${name}`, async (c) => {
      const body = (await c.req.json()) as Res;
      if ([...store.values()].some((r) => r.externalId === body.externalId)) return c.json({ status: "409" }, 409);
      const r = { ...body, id: String(next++) };
      store.set(r.id, r);
      return c.json(r, 201);
    });
    app.patch(`/${name}/:id`, async (c) => {
      const r = store.get(c.req.param("id"));
      if (!r) return c.json({ status: "404" }, 404);
      const { Operations } = (await c.req.json()) as { Operations: { op: string; path?: string; value: unknown }[] };
      for (const o of Operations) {
        if (o.op.toLowerCase() !== "replace") throw new Error(`unexpected op ${o.op}`);
        if (o.path) r[o.path] = o.value;
        else Object.assign(r, o.value);
      }
      return c.json(r);
    });
    app.delete(`/${name}/:id`, (c) => (store.delete(c.req.param("id")) ? c.body(null, 204) : c.json({}, 404)));
  }

  return {
    users,
    groups,
    failNext: (n: number) => void (failNext = n),
    fetch: ((url: string | URL | Request, init?: RequestInit) =>
      app.fetch(new Request(String(url).replace("https://product.test/scim/v2", "http://x"), init))) as typeof fetch,
    /** The product's view of a role: its label and the emails of its holders. */
    role(externalId: string) {
      const g = [...groups.values()].find((r) => r.externalId === externalId);
      if (!g) return undefined;
      const members = (g.members as { value: string }[]) ?? [];
      return { label: g.displayName, holders: members.map((m) => users.get(m.value)?.userName).sort() };
    },
    user(externalId: string) {
      return [...users.values()].find((r) => r.externalId === externalId);
    },
  };
}
