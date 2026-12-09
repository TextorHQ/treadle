import Provider, { type ClientMetadata } from "oidc-provider";
import type { Db } from "../db/index.js";
import type { Directory } from "../directory.js";
import type { Sealer } from "../seal.js";
import { pgAdapter } from "./adapter.js";
import { cookieKeys, signingKeys } from "./keys.js";

/**
 * The OpenID Connect provider products sign in against. The claims follow docs/contract.md:
 * sub, email, email_verified, name and the organization. No roles, but for one: org_admin, which a
 * product asks for only when an admin connects their organization to it.
 */
export async function createProvider(opts: {
  issuer: string;
  db: Db;
  sealer: Sealer;
  directory: Directory;
  clients: ClientMetadata[];
}) {
  const { db, directory, sealer } = opts;
  const provider = new Provider(opts.issuer, {
    adapter: pgAdapter(db),
    clients: opts.clients,
    jwks: { keys: await signingKeys(db, sealer) },
    cookies: { keys: await cookieKeys(db, sealer) },
    scopes: ["openid", "email", "profile", "org", "org_admin", "offline_access"],
    claims: {
      openid: ["sub"],
      email: ["email", "email_verified"],
      profile: ["name"],
      org: ["org_id", "org_name"],
      org_admin: ["org_admin"],
    },
    // The contract puts the claims in the ID token, not only behind the userinfo endpoint.
    conformIdTokenClaims: false,
    pkce: { required: () => true },
    features: {
      devInteractions: { enabled: false },
      backchannelLogout: { enabled: true },
      revocation: { enabled: true },
    },
    ttl: { IdToken: 300, AccessToken: 600, AuthorizationCode: 60, Interaction: 600, Session: 14 * 86400 },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    async findAccount(_ctx, id) {
      const p = await directory.person(id);
      // A deactivated person gets no tokens, so a session they still hold stops working.
      if (!p?.active) return undefined;
      const emailVerified = await directory.emailVerified(p.org_id, p.email);
      const admin = await directory.isAdmin(p.id);
      return {
        accountId: p.id,
        async claims() {
          return {
            sub: p.id,
            email: p.email,
            email_verified: emailVerified,
            ...(p.name ? { name: p.name } : {}),
            org_id: p.org_id,
            org_name: p.org_name,
            // Left out, never false, for anyone who does not hold the Admins role now.
            ...(admin ? { org_admin: true } : {}),
          };
        },
      };
    },
  });
  provider.proxy = true;
  return provider;
}

export type TreadleProvider = Awaited<ReturnType<typeof createProvider>>;
