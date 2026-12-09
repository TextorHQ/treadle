import { cpSync } from "node:fs";
cpSync("src/db/migrations", "dist/db/migrations", { recursive: true });
cpSync("src/http/public", "dist/http/public", { recursive: true });
