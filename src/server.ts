import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import type { ClientMetadata } from "oidc-provider";
import { loadConfig } from "./config.js";
import { openDb, type Db } from "./db/index.js";
import { Directory, Refused } from "./directory.js";
import { createApp } from "./http/app.js";
import { ADMIN_CLIENT_ID, adminApp } from "./http/admin.js";
import { secret } from "./oidc/keys.js";
import { randomBytes } from "node:crypto";
import { createProvider } from "./oidc/provider.js";
import { ScimFeed } from "./scim/feed.js";
import { DirectorySync } from "./upstreams/directory-sync.js";
import { WorkosUpstream } from "./upstreams/workos.js";
import type { Upstream } from "./upstream.js";

const own = /^\/(healthz$|sso\/|interaction\/|admin(\/|$))/;

/** One server: Treadle's own pages, and the OpenID Connect provider for everything else. */
export async function createTreadle(opts: { issuer: string; db: Db; clients: ClientMetadata[]; upstream: Upstream }) {
  const directory = new Directory(opts.db);
  const feed = new ScimFeed(opts.db);
  // The admin pages are a client of Treadle's own provider, like any product.
  const adminSecret = await secret(opts.db, "admin.client.secret", () => randomBytes(32).toString("base64url"));
  const sessionKey = await secret(opts.db, "admin.session.key", () => randomBytes(32).toString("base64url"));
  const adminClient: ClientMetadata = {
    client_id: ADMIN_CLIENT_ID,
    client_secret: adminSecret,
    redirect_uris: [new URL("/admin/callback", opts.issuer).toString()],
  };
  const provider = await createProvider({
    issuer: opts.issuer,
    db: opts.db,
    directory,
    clients: [...opts.clients, adminClient],
  });
  const app = createApp({ provider, directory, upstream: opts.upstream });
  app.route("/", adminApp({ issuer: opts.issuer, directory, feed, clientSecret: adminSecret, sessionKey }));
  const pages = getRequestListener(app.fetch);
  const oidc = provider.callback();
  const server: Server = createServer((req, res) => {
    if (own.test(new URL(req.url ?? "/", "http://x").pathname)) return pages(req, res);
    return oidc(req, res);
  });
  return { server, directory, provider, feed };
}

const noUpstream: Upstream = {
  async start() {
    throw new Refused("company sign-in is not set up on this server");
  },
  async finish() {
    throw new Refused("company sign-in is not set up on this server");
  },
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const db = await openDb({ databaseUrl: config.DATABASE_URL, dataDir: config.DATA_DIR });
  const { server, feed, directory } = await createTreadle({
    issuer: config.ISSUER,
    db,
    clients: config.TREADLE_CLIENTS,
    upstream:
      config.WORKOS_CLIENT_ID && config.WORKOS_API_KEY
        ? new WorkosUpstream(db, {
            clientId: config.WORKOS_CLIENT_ID,
            apiKey: config.WORKOS_API_KEY,
            redirectUri: new URL("/sso/callback", config.ISSUER).toString(),
          })
        : noUpstream,
  });
  feed.start();
  if (config.WORKOS_API_KEY) new DirectorySync(db, directory, { apiKey: config.WORKOS_API_KEY }).start();
  server.listen(config.PORT, () => console.log(`treadle listening on ${config.PORT} as ${config.ISSUER}`));
}
