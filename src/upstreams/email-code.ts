import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/index.js";
import { Refused, type SignIn } from "../directory.js";
import type { Mailer } from "../mail.js";
import { secret } from "../oidc/keys.js";
import type { Sealer } from "../seal.js";

const CODE_LIFE_MS = 10 * 60_000;
const MAX_TRIES = 5;
const PER_MINUTE = 1;
const PER_HOUR = 5;

/**
 * Sign-in by a six-digit code sent to a work email. A code belongs to one interaction (one
 * browser), works once, for ten minutes, and ends after five wrong tries. Only an HMAC of it is
 * stored. Who gets a code is the caller's page to hide: `send` says nothing about whether it mailed.
 */
export class EmailCode {
  private key?: Promise<string>;

  constructor(
    private db: Db,
    private sealer: Sealer,
    private mailer: Mailer,
    private now: () => Date = () => new Date(),
  ) {}

  private hmac(uid: string, email: string, code: string) {
    this.key ??= secret(this.db, this.sealer, "email.code.key", () => randomBytes(32).toString("base64url"));
    return this.key.then((k) => createHmac("sha256", k).update(`${uid}\n${email}\n${code}`).digest("hex"));
  }

  /**
   * Mails a code when this address may have one, and sends nothing otherwise: no organization
   * on a verified domain, an organization with company sign-in, a deactivated person, a person
   * who signs in another way, or a limit hit. Returns whether it mailed, for tests, never for pages.
   */
  async send(uid: string, rawEmail: string, product: string): Promise<boolean> {
    const email = rawEmail.trim().toLowerCase();
    const [org] = await this.db.query<{ id: string }>(
      `select o.id from org_domain d join org o on o.id = d.org_id
       where d.domain = $1 and d.verified_at is not null and o.workos_org_id is null`,
      [email.split("@")[1] ?? ""],
    );
    if (!org) return false;
    const [person] = await this.db.query<{ active: boolean; idp_subject: string | null }>(
      "select active, idp_subject from person where org_id = $1 and lower(email) = $2",
      [org.id, email],
    );
    if (person && (!person.active || (person.idp_subject !== null && person.idp_subject !== `email:${email}`))) return false;

    const now = this.now();
    const hourAgo = new Date(now.getTime() - 3_600_000);
    const minuteAgo = new Date(now.getTime() - 60_000);
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    const hash = await this.hmac(uid, email, code);
    const allowed = await this.db.tx(async (q) => {
      await q.query("delete from email_code_send where sent_at < $1", [hourAgo]);
      await q.query("delete from email_code where expires_at < $1", [now]);
      const [n] = await q.query<{ hour: number; minute: number }>(
        `select count(*)::int as hour, count(*) filter (where sent_at > $3)::int as minute
         from email_code_send where email = $1 and sent_at > $2`,
        [email, hourAgo, minuteAgo],
      );
      if (n!.hour >= PER_HOUR || n!.minute >= PER_MINUTE) return false;
      await q.query("insert into email_code_send (email, sent_at) values ($1, $2)", [email, now]);
      await q.query(
        `insert into email_code (uid, email, org_id, code_hash, created_at, expires_at, attempts)
         values ($1, $2, $3, $4, $5, $6, 0)
         on conflict (uid) do update set email = $2, org_id = $3, code_hash = $4, created_at = $5, expires_at = $6, attempts = 0`,
        [uid, email, org.id, hash, now, new Date(now.getTime() + CODE_LIFE_MS)],
      );
      return true;
    });
    if (!allowed) return false;
    // Not awaited, so a page takes as long to show whether or not a mail went.
    void this.mailer
      .send({
        to: email,
        subject: "Your sign-in code",
        text: `Your code is ${code}\n\nIt is for signing in to ${product}. It works for 10 minutes, in the browser where you asked for it.\n\nIf you did not ask for this, ignore this mail.\n`,
      })
      .catch((err) => console.error("could not send a sign-in code:", err));
    return true;
  }

  /** Sends a new code to the address this interaction last asked about, if it asked. */
  async resend(uid: string, product: string) {
    const [row] = await this.db.query<{ email: string }>("select email from email_code where uid = $1", [uid]);
    if (row) await this.send(uid, row.email, product);
  }

  /** Checks a code. A right one is spent. Throws Refused for a wrong, spent or expired one. */
  async verify(uid: string, code: string): Promise<SignIn> {
    const wrong = new Refused("that code is wrong or has run out");
    const [row] = await this.db.query<{ email: string; org_id: string; code_hash: string }>(
      `update email_code set attempts = attempts + 1
       where uid = $1 and attempts < $2 and expires_at > $3
       returning email, org_id, code_hash`,
      [uid, MAX_TRIES, this.now()],
    );
    if (!row) throw wrong;
    const want = Buffer.from(row.code_hash, "hex");
    const got = Buffer.from(await this.hmac(uid, row.email, code), "hex");
    if (!timingSafeEqual(want, got)) throw wrong;
    // Only one of two racing right answers deletes the row.
    const spent = await this.db.query("delete from email_code where uid = $1 returning uid", [uid]);
    if (!spent.length) throw wrong;
    return { orgId: row.org_id, email: row.email, idpSubject: `email:${row.email}`, via: "email" };
  }
}
