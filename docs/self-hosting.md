# Self-hosting

Treadle runs as one container with its own embedded database, or against Postgres. WorkOS is optional: a company without it signs in with a code sent by email, if you set up mail.

Status: the OpenID Connect provider, organizations, people, roles, company sign-in and Directory Sync through WorkOS, and the SCIM feed to products, and sign-in by a code sent by email work.

## Run it

```sh
docker build -t treadle .
docker run -p 8080:8080 -v treadle-data:/data \
  -e ISSUER=https://id.example.com \
  -e TREADLE_CLIENTS='[{"client_id":"mordant","client_secret":"…","redirect_uris":["https://mordant.example.com/auth/callback"]}]' \
  treadle
```

## Your first organization

Before anyone can sign in, make an organization and its first admin:

```sh
docker exec <container> node dist/cli.js org create --name "Acme" --domain acme.com --admin ana@acme.com --workos org_01ABC
```

Check that the organization owns the domain first: anyone with an address on it can sign in. `--workos` links the organization's WorkOS organization, for company sign-in and Directory Sync.

The first organization you make is the home organization. Its first admin also holds its Operators role, and so can open `{ISSUER}/instance`: the issuer, signing keys, database, plug-ins, products, and every organization with counts but never names of people. Operators can add organizations there too. Operators is an ordinary role: the home organization's admins give it and take it away, and it always keeps one holder.

Then the admin signs in at `{ISSUER}/admin`. An admin is whoever holds the organization's Admins role. From there they add people, roles and products, prove more domains with a DNS TXT record, and read or download everything that changed. An organization always keeps at least one admin.

Anyone can see their own roles, sessions and history at `{ISSUER}/account`, and download it as JSON.

Deactivating a person, or signing them out everywhere, ends their sessions and tokens at once. Each product with a `backchannel_logout_uri` also gets a logout token, so it can end its own sessions. If the product does not answer 200 or 204, Treadle tries again, at longer and longer gaps, for a day. The person's page in the admin screens shows which products were told.

## Who signs in how

Treadle finds the organization by the domain of the email, and only a domain the organization has verified counts.

- An organization linked to WorkOS signs in through its company provider, and only that way. Treadle never sends it a code, so a person removed at the company's provider cannot get in by email.
- Any other organization gets a code, if `SMTP_URL` is set. Treadle mails six digits. The code works once, for 10 minutes, in the browser that asked for it, and ends after five wrong tries. Treadle sends an address at most one code a minute and five an hour.
- Without mail, an organization with no WorkOS link cannot sign in.

After someone enters an email, the page always says "If this address can sign in here, we sent it a code", and a mail goes only when it should. An unknown address, a deactivated person, a person who signs in another way, and a hit limit all look the same and send nothing. A person who signs in with a code is added on first sign-in if the address is on a verified domain, or matched to the person an admin invited. The audit log says whether each sign-in came by code or through the company.

## Settings

| Variable | Needed | What it does |
|---|---|---|
| `ISSUER` | yes | The public address products use as the OpenID Connect issuer. Products read `{ISSUER}/.well-known/openid-configuration`. |
| `TREADLE_CLIENTS` | yes | The products that sign people in: a JSON list of `client_id`, `client_secret` (32 characters or more), `redirect_uris`, and optionally `client_name` (shown on the sign-in page), `token_endpoint_auth_method` and `backchannel_logout_uri` (where Treadle posts a logout token; the address must be reachable from Treadle, private networks included). The `client_id` `treadle` is taken by Treadle's own pages. Use `"token_endpoint_auth_method": "none"` for phone apps. |
| `WORKOS_CLIENT_ID`, `WORKOS_API_KEY` | no | Turn on company sign-in and Directory Sync through WorkOS. Add `{ISSUER}/sso/callback` as a redirect URI in WorkOS. Treadle reads directory changes from the WorkOS Events API every five seconds. Organizations linked to WorkOS sign in only through it. |
| `SMTP_URL`, `MAIL_FROM` | no | Turn on sign-in by a code sent by email. `SMTP_URL` names any mail server that speaks SMTP, such as `smtps://user:pass@mail.example.com:465` or `smtp://mail.example.com:587`. `MAIL_FROM` is the address the mail comes from, and is needed when `SMTP_URL` is set: Treadle refuses to start without it. Without `SMTP_URL`, email sign-in is off. |
| `DATABASE_URL` | no | A Postgres connection string. Without it, Treadle keeps an embedded database in `DATA_DIR`. |
| `TREADLE_KEY` | no, but set it with `DATABASE_URL` | 32 random bytes in base64url, such as the output of `node -p "crypto.randomBytes(32).toString('base64url')"`. Treadle seals with it the SCIM tokens it holds for products, its signing keys, its cookie keys and its own client secrets. Without it, Treadle reads `treadle.key` in `DATA_DIR`, and makes that file on first start. With `DATABASE_URL` set, always set `TREADLE_KEY` too: if `DATA_DIR` does not last, the key file is lost on the next deploy, and with it everything Treadle sealed. Treadle warns at start when it is missing. A key of any other length is refused. |
| `DATA_DIR` | no | Where the embedded database lives. `/data` in the container. |
| `PORT` | no | `8080` by default. |

Treadle makes its signing keys (RS256 and ES256) and cookie keys on first start and keeps them in the database. It also keeps there the SCIM token for each product. All of these are sealed (AES-256-GCM) with `TREADLE_KEY`, which lives outside the database, so a copy of the database does not hand over the keys or the tokens. An instance from before sealing keeps its keys: Treadle seals them in place on the next start, and nobody is signed out.

If you set no `TREADLE_KEY`, Treadle makes a key file, `treadle.key`, in `DATA_DIR` with mode 0600. With the embedded database that file sits beside the database, so it protects little: anyone who copies the data folder gets both. Set `TREADLE_KEY` from a secret store, and keep it apart from your database backups.

Back up the database and keep the key safe. If you lose the key, Treadle cannot open what it sealed: you must enter every product's SCIM token again, and everyone is signed out. If you lose the database, everyone is signed out and every product's link to its people breaks.

Run it behind a proxy that ends TLS and sets `X-Forwarded-Proto`. Treadle trusts those headers.
