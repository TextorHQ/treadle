# Self-hosting

Treadle runs as one container with its own embedded database, or against Postgres. WorkOS is optional: without it, a company signs in through an upstream you choose.

Status: the OpenID Connect provider, organizations, people and roles work. Sign-in upstreams (WorkOS and email) and the SCIM feed to products come next, so a fresh instance cannot sign anyone in yet.

## Run it

```sh
docker build -t treadle .
docker run -p 8080:8080 -v treadle-data:/data \
  -e ISSUER=https://id.example.com \
  -e TREADLE_CLIENTS='[{"client_id":"mordant","client_secret":"…","redirect_uris":["https://mordant.example.com/auth/callback"]}]' \
  treadle
```

## Settings

| Variable | Needed | What it does |
|---|---|---|
| `ISSUER` | yes | The public address products use as the OpenID Connect issuer. Products read `{ISSUER}/.well-known/openid-configuration`. |
| `TREADLE_CLIENTS` | yes | The products that sign people in: a JSON list of `client_id`, `client_secret` (32 characters or more), `redirect_uris`, and optionally `token_endpoint_auth_method` and `backchannel_logout_uri`. Use `"token_endpoint_auth_method": "none"` for phone apps. |
| `DATABASE_URL` | no | A Postgres connection string. Without it, Treadle keeps an embedded database in `DATA_DIR`. |
| `DATA_DIR` | no | Where the embedded database lives. `/data` in the container. |
| `PORT` | no | `8080` by default. |

Treadle makes its signing keys (RS256 and ES256) and cookie keys on first start and keeps them in the database. Back the database up; losing it signs everyone out and breaks every product's link to its people.

Run it behind a proxy that ends TLS and sets `X-Forwarded-Proto`. Treadle trusts those headers.
