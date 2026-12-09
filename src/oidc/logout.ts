import { randomUUID } from "node:crypto";
import type { Db } from "../db/index.js";
import { backoff } from "../scim/feed.js";
import type { TreadleProvider } from "./provider.js";

/** A job that has failed this long after it was made stops retrying. */
const GIVE_UP_HOURS = 24;

interface Job {
  id: string;
  client_id: string;
  person_id: string;
  attempts: number;
  expired: boolean;
}

export interface LogoutStatus {
  client_id: string;
  waiting: boolean;
  /** Set once the job ran out of time. */
  gave_up: boolean;
  last_error: string | null;
  reached: string | null;
}

/**
 * Tells each product that a person is signed out, as OpenID Connect Back-Channel Logout 1.0 asks.
 * The token names the person and no session, so a product ends all of that person's sessions.
 * Delivery retries like the SCIM feed, for a day.
 */
export class LogoutFeed {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private db: Db,
    private provider: TreadleProvider,
    private fetcher: typeof fetch = fetch,
  ) {}

  /** Sends every logout that is due. Returns how many got through. */
  async runDue(limit = 50) {
    const jobs = await this.db.query<Job>(
      `select id, client_id, person_id, attempts, created_at < now() - make_interval(hours => $2) as expired
       from logout_job where done_at is null and next_at <= now() order by id limit $1`,
      [limit, GIVE_UP_HOURS],
    );
    let done = 0;
    for (const job of jobs) {
      try {
        await this.send(job.client_id, job.person_id);
        await this.db.query("update logout_job set done_at = now(), last_error = null where id = $1", [job.id]);
        done++;
      } catch (err) {
        const message = String(err instanceof Error ? err.message : err);
        // Past a day the job stays as it is, with its error, and nothing tries it again.
        await this.db.query(
          `update logout_job set attempts = attempts + 1, last_error = $2,
             next_at = case when $4 then 'infinity'::timestamptz else now() + make_interval(secs => $3) end where id = $1`,
          [job.id, message, backoff(job.attempts), job.expired],
        );
      }
    }
    return done;
  }

  /** For each product with a logout address, how this person's last sign-out went. */
  async status(personId: string): Promise<LogoutStatus[]> {
    return this.db.query<LogoutStatus>(
      `select client_id,
         bool_or(done_at is null) as waiting,
         bool_or(done_at is null and next_at = 'infinity') as gave_up,
         (array_agg(last_error order by id desc) filter (where done_at is null))[1] as last_error,
         max(done_at) as reached
       from logout_job where person_id = $1 group by client_id order by client_id`,
      [personId],
    );
  }

  start() {
    this.timer = setInterval(async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.runDue();
      } catch (err) {
        console.error("logout feed:", err);
      } finally {
        this.running = false;
      }
    }, 1000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Posts a fresh logout token. The provider's own `backchannelLogout` is not used: it gives up after 2.5 seconds and refuses private addresses, which a self-hosted product may have. */
  private async send(clientId: string, personId: string) {
    const client = await this.provider.Client.find(clientId);
    const uri = (client as { backchannelLogoutUri?: string } | undefined)?.backchannelLogoutUri;
    if (!client || !uri) return; // The product no longer asks for logouts.
    const token = new this.provider.IdToken({}, { client });
    token.set("sub", personId);
    token.set("events", { "http://schemas.openid.net/event/backchannel-logout": {} });
    token.set("jti", randomUUID());
    const res = await this.fetcher(uri, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ logout_token: await token.issue({ use: "logout" }) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 200 && res.status !== 204) throw new Error(`POST ${uri}: expected 200, got ${res.status}`);
  }
}
