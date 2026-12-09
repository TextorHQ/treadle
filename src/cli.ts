import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { Directory } from "./directory.js";

const usage = `Usage:
  treadle org create --name <name> --domain <domain> --admin <email> [--workos <org_id>]

Creates an organization, verifies its domain, and makes <email> its first admin.
Check that the organization owns the domain before you run this.`;

/** Sets up what has to exist before anyone can sign in: an organization and its first admin. */
async function main(argv: string[]) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      domain: { type: "string" },
      admin: { type: "string" },
      workos: { type: "string" },
    },
  });
  if (positionals.join(" ") !== "org create" || !values.name || !values.domain || !values.admin) {
    console.error(usage);
    process.exit(2);
  }
  const config = loadConfig({ ISSUER: "http://localhost", ...process.env });
  const db = await openDb({ databaseUrl: config.DATABASE_URL, dataDir: config.DATA_DIR });
  const dir = new Directory(db);
  const actor = "system";
  const org = await dir.createOrg(values.name, actor);
  await dir.verifyDomain(org.id, values.domain, actor);
  if (values.workos) await dir.linkWorkos(org.id, values.workos, actor);
  const admin = await dir.invite(org.id, values.admin, actor);
  await dir.grant(await dir.adminsRole(org.id), admin, actor);
  console.log(`Created ${values.name} (${org.id}). ${values.admin} is its admin and can sign in at /admin.`);
  await db.close();
}

await main(process.argv.slice(2));
