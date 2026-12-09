import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { Directory } from "./directory.js";

const usage = `Usage:
  treadle org create --name <name> --domain <domain> --admin <email> [--workos <org_id>]

Creates an organization, verifies its domain, and makes <email> its first admin.
The first organization is home: its first admin also holds Operators and can open /instance.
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
  // The first organization is home: its admin also runs this Treadle.
  const home = !(await dir.operatorsRole());
  const org = await dir.setUpOrg(
    { name: values.name, domain: values.domain, admin: values.admin, workos: values.workos, home },
    "system",
  );
  console.log(
    `Created ${values.name} (${org.id}). ${values.admin} is its admin and can sign in at /admin.` +
      (home ? ` It is the home organization, so ${values.admin} is also an operator and can open /instance.` : ""),
  );
  await db.close();
}

await main(process.argv.slice(2));
