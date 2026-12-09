import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { Directory } from "../src/directory.js";
import { ScimFeed } from "../src/scim/feed.js";
import { loadSealer, Sealer } from "../src/seal.js";
import { fakeScim } from "./fake-scim.js";

const key = () => randomBytes(32).toString("base64url");

describe("sealer", () => {
  it("opens what it sealed, and seals the same text differently each time", () => {
    const s = new Sealer(key());
    const a = s.seal("hello", "ctx");
    expect(a).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(a).not.toContain("hello");
    expect(s.open(a, "ctx")).toBe("hello");
    expect(s.seal("hello", "ctx")).not.toBe(a);
  });

  it("refuses a wrong key, a wrong context and a bad shape", () => {
    const sealed = new Sealer(key()).seal("hello", "ctx");
    expect(() => new Sealer(key()).open(sealed, "ctx")).toThrow(/would not open/);
    const s = new Sealer(key());
    const mine = s.seal("hello", "row:1");
    expect(() => s.open(mine, "row:2")).toThrow(/would not open/);
    expect(() => s.open("plain text", "row:1")).toThrow(/not in the form/);
  });

  it("refuses a key of the wrong length", () => {
    expect(() => new Sealer(randomBytes(16).toString("base64url"))).toThrow(/32 random bytes/);
    expect(() => loadSealer({ key: "short", dataDir: tmpdir() })).toThrow(/32 random bytes/);
  });

  it("makes a key file on first start, readable only by its owner, and reuses it", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "treadle-")), "data");
    const first = loadSealer({ dataDir: dir });
    expect(statSync(join(dir, "treadle.key")).mode & 0o777).toBe(0o600);
    const text = readFileSync(join(dir, "treadle.key"), "utf8");
    expect(loadSealer({ dataDir: dir }).open(first.seal("x", "c"), "c")).toBe("x");
    expect(readFileSync(join(dir, "treadle.key"), "utf8")).toBe(text);
  });
});

describe("sealed SCIM tokens", () => {
  let db: Db;
  let orgId: string;
  let admin: string;
  let product: ReturnType<typeof fakeScim>;
  let sent: number;
  let fetcher: typeof fetch;

  beforeEach(async () => {
    db = await openDb({ inMemory: true });
    const dir = new Directory(db);
    orgId = (await dir.createOrg("Acme", "system")).id;
    await dir.verifyDomain(orgId, "acme.test", "system");
    admin = (await dir.signIn({ orgId, email: "admin@acme.test", idpSubject: "0" })).id;
    product = fakeScim("secret-product-token");
    sent = 0;
    fetcher = ((...a: Parameters<typeof fetch>) => {
      sent++;
      return product.fetch(...a);
    }) as typeof fetch;
  });
  afterEach(() => db.close());

  const connect = (feed: ScimFeed) =>
    feed.addProduct(orgId, { name: "Mordant", scimUrl: "https://product.test/scim/v2", scimToken: "secret-product-token" }, admin);

  it("keeps the token out of the product row, yet the push arrives with it", async () => {
    const feed = new ScimFeed(db, new Sealer(key()), fetcher);
    await connect(feed);
    const rows = await db.query("select * from product");
    expect(JSON.stringify(rows)).not.toContain("secret-product-token");
    await feed.runDue();
    expect(product.groups.size).toBeGreaterThan(0);
    expect(sent).toBeGreaterThan(0);
  });

  it("keeps a replaced token out of the row too", async () => {
    const feed = new ScimFeed(db, new Sealer(key()), fetcher);
    const id = await connect(feed);
    await feed.replaceToken(orgId, id, "another-product-token-1", admin);
    expect(JSON.stringify(await db.query("select * from product"))).not.toContain("another-product-token-1");
  });

  it("seals a token left in the clear by an older version, and still pushes", async () => {
    const feed = new ScimFeed(db, new Sealer(key()), fetcher);
    const id = await connect(feed);
    await db.query("update product set scim_token = 'secret-product-token', scim_token_sealed = null where id = $1", [id]);
    await feed.sealPlainTokens();
    await feed.sealPlainTokens(); // a second start changes nothing
    const [row] = await db.query<{ scim_token: string | null; scim_token_sealed: string | null }>("select * from product");
    expect(row!.scim_token).toBeNull();
    expect(JSON.stringify(row)).not.toContain("secret-product-token");
    await feed.runDue();
    expect(product.groups.size).toBeGreaterThan(0);
  });

  it("fails closed with the wrong key: shows an error and sends nothing", async () => {
    await connect(new ScimFeed(db, new Sealer(key()), fetcher));
    const wrong = new ScimFeed(db, new Sealer(key()), fetcher);
    expect(await wrong.runDue()).toBe(0);
    expect(sent).toBe(0);
    const [p] = await wrong.products(orgId);
    expect(p!.waiting).toBeGreaterThan(0);
    expect(p!.last_error).toMatch(/will not open, so nothing was sent/);
  });
});
