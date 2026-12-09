import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import type { ClientMetadata } from "oidc-provider";
import { loadConfig } from "./config.js";
import { openDb, type Db } from "./db/index.js";
import { Directory, Refused } from "./directory.js";
import { createApp } from "./http/app.js";
import { adminApp } from "./http/admin/index.js";
import { accountApp } from "./http/account.js";
import { instanceApp } from "./http/instance.js";
import { SELF_CLIENT_ID, SELF_PAGES } from "./http/own-sign-in.js";
import { assets } from "./http/ui.js";
import { resolveTxt } from "node:dns/promises";
import type { TxtLookup } from "./directory.js";
import { secret } from "./oidc/keys.js";
import { randomBytes } from "node:crypto";
import { createProvider } from "./oidc/provider.js";
import { loadSealer, type Sealer } from "./seal.js";
import { LogoutFeed } from "./oidc/logout.js";
import { ScimFeed } from "./scim/feed.js";
import { DirectorySync } from "./upstreams/directory-sync.js";
import { WorkosUpstream } from "./upstreams/workos.js";
import type { Upstream } from "./upstream.js";
import { smtpMailer, type Mailer } from "./mail.js";
import { EmailCode } from "./upstreams/email-code.js";
import { RoutedUpstream } from "./upstreams/route.js";

const own = /^\/(healthz$|sso\/|interaction\/|assets\/|(admin|account|instance)(\/|$))/;

/** One server: Treadle's own pages, and the OpenID Connect provider for everything else. */
export async function createTreadle(opts: {
  issuer: string;
  db: Db;
  /** Seals what the database must not hold in the clear. */
  sealer: Sealer;
  clients: ClientMetadata[];
  /** Company sign-in. */
  upstream: Upstream;
  /** Sends the codes for email sign-in. Without it, email sign-in is off. */
  mailer?: Mailer;
  /** The time, which a test can move. */
  now?: () => Date;
  /** The company sign-in's name, such as "WorkOS", when there is one. */
  upstreamName?: string;
  directorySync?: boolean;
  lookup?: TxtLookup;
}) {
  // Products that gave a logout address hear of every removal; Treadle's own client never does.
  const logoutClients = opts.clients.filter((c) => c.backchannel_logout_uri).map((c) => c.client_id);
  const directory = new Directory(opts.db, logoutClients);
  const feed = new ScimFeed(opts.db, opts.sealer);
  await feed.sealPlainTokens();
  // Treadle's own pages are a client of Treadle's own provider, like any product.
  const clientSecret = await secret(opts.db, opts.sealer, "self.client.secret", () => randomBytes(32).toString("base64url"));
  const sessionKey = await secret(opts.db, opts.sealer, "self.session.key", () => randomBytes(32).toString("base64url"));
  const selfClient: ClientMetadata = {
    client_id: SELF_CLIENT_ID,
    client_secret: clientSecret,
    redirect_uris: SELF_PAGES.map((base) => new URL(`${base}/callback`, opts.issuer).toString()),
  };
  const provider = await createProvider({
    issuer: opts.issuer,
    db: opts.db,
    sealer: opts.sealer,
    directory,
    clients: [...opts.clients, selfClient],
  });
  const logout = new LogoutFeed(opts.db, provider);
  const clientNames = new Map(opts.clients.map((c) => [c.client_id, String(c.client_name ?? c.client_id)]));
  const emailCode = opts.mailer ? new EmailCode(opts.db, opts.sealer, opts.mailer, opts.now) : undefined;
  const upstream = emailCode ? new RoutedUpstream(opts.db, opts.upstream, emailCode) : opts.upstream;
  const app = createApp({ provider, directory, upstream, emailCode, clientNames });
  assets(app);
  app.route(
    "/",
    adminApp({
      issuer: opts.issuer,
      directory,
      feed,
      logout,
      clientNames,
      clientSecret,
      sessionKey,
      lookup: opts.lookup ?? resolveTxt,
      upstreamName: opts.upstreamName,
      directorySync: opts.directorySync ?? false,
      secure: opts.issuer.startsWith("https:"),
    }),
  );
  app.route("/", accountApp({ issuer: opts.issuer, directory, feed, clientSecret, sessionKey }));
  app.route(
    "/",
    instanceApp({
      issuer: opts.issuer,
      db: opts.db,
      sealer: opts.sealer,
      directory,
      clientSecret,
      sessionKey,
      database: opts.db.kind,
      upstreamName: opts.upstreamName,
      directorySync: opts.directorySync ?? false,
      clients: opts.clients.map((c) => ({ client_id: c.client_id, client_name: c.client_name, redirect_uris: c.redirect_uris ?? [] })),
    }),
  );
  const pages = getRequestListener(app.fetch);
  const oidc = provider.callback();
  const server: Server = createServer((req, res) => {
    if (own.test(new URL(req.url ?? "/", "http://x").pathname)) return pages(req, res);
    return oidc(req, res);
  });
  return { server, directory, provider, feed, logout };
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
  if (config.DATABASE_URL && !config.TREADLE_KEY)
    console.warn("TREADLE_KEY is not set: the key is a file in DATA_DIR. If that folder does not last, everything sealed is lost. Set TREADLE_KEY.");
  const sealer = loadSealer({ key: config.TREADLE_KEY, dataDir: config.DATA_DIR });
  const { server, feed, logout, directory } = await createTreadle({
    issuer: config.ISSUER,
    db,
    sealer,
    clients: config.TREADLE_CLIENTS,
    upstream:
      config.WORKOS_CLIENT_ID && config.WORKOS_API_KEY
        ? new WorkosUpstream(db, {
            clientId: config.WORKOS_CLIENT_ID,
            apiKey: config.WORKOS_API_KEY,
            redirectUri: new URL("/sso/callback", config.ISSUER).toString(),
          })
        : noUpstream,
    mailer: config.SMTP_URL ? smtpMailer(config.SMTP_URL, config.MAIL_FROM!) : undefined,
    upstreamName: config.WORKOS_CLIENT_ID && config.WORKOS_API_KEY ? "WorkOS" : undefined,
    directorySync: Boolean(config.WORKOS_API_KEY),
  });
  feed.start();
  logout.start();
  if (config.WORKOS_API_KEY) new DirectorySync(db, directory, { apiKey: config.WORKOS_API_KEY }).start();
  server.listen(config.PORT, () => console.log(`treadle listening on ${config.PORT} as ${config.ISSUER}`));
}
