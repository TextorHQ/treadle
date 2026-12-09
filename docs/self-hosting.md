# Self-hosting

Treadle runs as one container with its own embedded database, or against Postgres. WorkOS is optional: without it, a company signs in through an upstream you choose.

Status: the OpenID Connect provider, organizations, people, roles, company sign-in and Directory Sync through WorkOS, and the SCIM feed to products work. Email sign-in comes next.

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

Deactivating a person, or signing them out everywhere, ends their sessions and tokens at once.

## Settings

| Variable | Needed | What it does |
|---|---|---|
| `ISSUER` | yes | The public address products use as the OpenID Connect issuer. Products read `{ISSUER}/.well-known/openid-configuration`. |
| `TREADLE_CLIENTS` | yes | The products that sign people in: a JSON list of `client_id`, `client_secret` (32 characters or more), `redirect_uris`, and optionally `client_name` (shown on the sign-in page), `token_endpoint_auth_method` and `backchannel_logout_uri`. The `client_id` `treadle` is taken by Treadle's own pages. Use `"token_endpoint_auth_method": "none"` for phone apps. |
| `WORKOS_CLIENT_ID`, `WORKOS_API_KEY` | no | Turn on company sign-in and Directory Sync through WorkOS. Add `{ISSUER}/sso/callback` as a redirect URI in WorkOS. Treadle reads directory changes from the WorkOS Events API every five seconds. Without them, no one can sign in yet; email sign-in comes later. |
| `DATABASE_URL` | no | A Postgres connection string. Without it, Treadle keeps an embedded database in `DATA_DIR`. |
| `DATA_DIR` | no | Where the embedded database lives. `/data` in the container. |
| `PORT` | no | `8080` by default. |

Treadle makes its signing keys (RS256 and ES256) and cookie keys on first start and keeps them in the database. Back the database up; losing it signs everyone out and breaks every product's link to its people.

Run it behind a proxy that ends TLS and sets `X-Forwarded-Proto`. Treadle trusts those headers.
