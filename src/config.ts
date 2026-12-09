import { z } from "zod";

const Client = z.object({
  client_id: z.string().min(1).refine((id) => id !== "treadle", "client_id treadle is Treadle's own"),
  /** The product's name, shown on the sign-in page. */
  client_name: z.string().min(1).optional(),
  client_secret: z.string().min(32).optional(),
  redirect_uris: z.array(z.url()).min(1),
  token_endpoint_auth_method: z.enum(["client_secret_basic", "private_key_jwt", "none"]).default("client_secret_basic"),
  backchannel_logout_uri: z.url().optional(),
});

const Config = z.object({
  ISSUER: z.url(),
  PORT: z.coerce.number().int().default(8080),
  DATABASE_URL: z.string().optional(),
  DATA_DIR: z.string().default("./data"),
  /** 32 random bytes in base64url. Seals SCIM tokens and Treadle's own keys in the database. Without it, a key file in DATA_DIR. */
  TREADLE_KEY: z.string().optional(),
  /** WorkOS, for company sign-in. Optional: without it, Treadle needs another upstream. */
  WORKOS_CLIENT_ID: z.string().optional(),
  WORKOS_API_KEY: z.string().optional(),
  /** The products that sign people in, as a JSON list of OpenID Connect client settings. */
  TREADLE_CLIENTS: z
    .string()
    .default("[]")
    .transform((s) => z.array(Client).parse(JSON.parse(s))),
});

export type Config = z.infer<typeof Config>;
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => Config.parse(env);
