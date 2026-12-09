import type { Db } from "../db/index.js";
import { Refused, type SignIn } from "../directory.js";
import type { Upstream } from "../upstream.js";
import type { EmailCode } from "./email-code.js";

/**
 * Picks the sign-in an email gets, by its organization. An organization with company sign-in
 * (a WorkOS link) only ever gets that, so a leaver removed at the company's provider cannot
 * get in by email. Any other organization on a verified domain gets an email code, when mail is set up.
 */
export class RoutedUpstream implements Upstream {
  /** Where the person goes to type the code. It stays on Treadle, in the same interaction. */
  static codePage = (uid: string) => `/interaction/${uid}/code`;

  constructor(
    private db: Db,
    private company: Upstream,
    private emailCode: EmailCode,
  ) {}

  async start(state: string, hint: { email?: string; orgId?: string; product?: string }) {
    const domain = hint.email?.split("@")[1]?.toLowerCase() ?? "";
    const [org] = await this.db.query<{ workos_org_id: string | null }>(
      `select o.workos_org_id from org_domain d join org o on o.id = d.org_id
       where d.domain = $1 and d.verified_at is not null`,
      [domain],
    );
    if (org?.workos_org_id) return this.company.start(state, hint);
    if (!hint.email) throw new Refused("there is no sign-in for this email");
    // The same page whether or not a mail goes, so it does not say who has an account.
    await this.emailCode.send(state, hint.email, hint.product ?? "Treadle");
    return RoutedUpstream.codePage(state);
  }

  finish(query: URLSearchParams): Promise<SignIn> {
    return this.company.finish(query);
  }
}
