import type { Db } from "../db/index.js";
import { Refused, type SignIn } from "../directory.js";
import type { Upstream } from "../upstream.js";

interface Profile {
  id: string;
  organization_id?: string | null;
  email: string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
}

/**
 * Company sign-in through WorkOS's standalone SSO API. WorkOS only says who signed in; Treadle
 * decides which organization that is and issues its own tokens. Roles never come from here.
 */
export class WorkosUpstream implements Upstream {
  constructor(
    private db: Db,
    private opts: { clientId: string; apiKey: string; redirectUri: string; api?: string },
    private fetcher: typeof fetch = fetch,
  ) {}

  private get api() {
    return this.opts.api ?? "https://api.workos.com";
  }

  async start(state: string, hint: { email?: string }) {
    const domain = hint.email?.split("@")[1]?.toLowerCase();
    const [org] = domain
      ? await this.db.query<{ workos_org_id: string | null }>(
          `select o.workos_org_id from org_domain d join org o on o.id = d.org_id
           where d.domain = $1 and d.verified_at is not null`,
          [domain],
        )
      : [];
    if (!org?.workos_org_id) throw new Refused("there is no company sign-in for this email");
    const q = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: this.opts.redirectUri,
      response_type: "code",
      organization: org.workos_org_id,
      state,
      ...(hint.email ? { login_hint: hint.email } : {}),
    });
    return `${this.api}/sso/authorize?${q}`;
  }

  async finish(query: URLSearchParams): Promise<SignIn> {
    const error = query.get("error");
    if (error) throw new Refused(query.get("error_description") ?? error);
    const code = query.get("code");
    if (!code) throw new Refused("the sign-in came back without a code");
    const res = await this.fetcher(`${this.api}/sso/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: this.opts.clientId,
        client_secret: this.opts.apiKey,
        grant_type: "authorization_code",
        code,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Refused(`the company sign-in failed (${res.status})`);
    const { profile } = (await res.json()) as { profile: Profile };
    const [org] = profile.organization_id
      ? await this.db.query<{ id: string }>("select id from org where workos_org_id = $1", [profile.organization_id])
      : [];
    if (!org) throw new Refused("this sign-in does not belong to an organization here");
    const name = profile.name ?? ([profile.first_name, profile.last_name].filter(Boolean).join(" ") || undefined);
    return { orgId: org.id, email: profile.email, idpSubject: `workos:${profile.id}`, via: "company", ...(name ? { name } : {}) };
  }
}
