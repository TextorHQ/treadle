# Contract

What a Textor product must accept to sign people in and learn who holds which role. Mordant is the first product to build against it.

Status: draft, version 1. Treadle and Mordant build against it.

A product talks to Treadle through two open standards and nothing else:

1. **Sign-in:** OpenID Connect. Treadle is the provider; the product is a relying party.
2. **Roles:** SCIM 2.0. The product runs a SCIM server; Treadle is the client that pushes to it.

A self-hoster points the same two seams at their own provider, such as Keycloak, Okta or Entra. So a product must never depend on anything in this file that only Treadle would send. Where providers differ, this file says what the product must tolerate.

The words "must", "must not" and "should" mean what [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) says they mean.

## 1. Sign-in: OpenID Connect

### Set-up

- The product is set up with **one issuer** per organization, or one for the whole instance. It reads everything else from `{issuer}/.well-known/openid-configuration` ([OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html)).
- For Textor hosted, the issuer is `https://id.textorhq.com`. A product must not hard-code it.
- Flow: authorization code with PKCE (`S256`), as [OAuth 2.1](https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/) requires. No implicit flow, no password grant.
- Web apps are confidential clients (`client_secret_basic` or `private_key_jwt`). Phone apps are public clients that follow [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252): the system browser, never an embedded web view, and a claimed `https` redirect or a private-use scheme.
- Scopes the product asks for: `openid email profile org`.

### The ID token

The product must check `iss`, `aud`, `azp` (when present), `exp`, `iat` and `nonce`, and the signature against the issuer's `jwks_uri`. Treadle signs with `RS256` (which every provider supports) and may add `ES256`. The product must accept both.

| Claim | Must be there | What it is | What the product does with it |
|---|---|---|---|
| `sub` | yes | The person's id at this issuer. Stable, never reassigned, at most 255 ASCII characters. | Keys the person on the pair (`iss`, `sub`). Never on email. |
| `email` | yes | The person's email address. | Shows it. Uses it as a contact, not an identity. |
| `email_verified` | yes | `true` only when Treadle has checked the address: it sits on a domain the organization has verified, or the person confirmed it by email. | May link an invited person to this sign-in by email only when this is `true`. |
| `org_id` | yes, with scope `org` | The organization's stable id at this issuer. | Puts the person in that organization. See below. |
| `org_name` | no | The organization's display name. | Shows it. Never keys on it. |
| `name`, `given_name`, `family_name` | no | The person's name. | Shows it. |
| `auth_time`, `acr`, `amr` | no | How and when the person signed in. | May ask for a fresh sign-in before a sensitive step. |

Rules:

- **No roles in tokens.** Treadle sends no `groups` or `roles` claim (the one exception is `org_admin` at connect, below), and a product must not read roles from any token, even if a self-hoster's provider sends them. Roles come only over SCIM. Two reasons: an agent never signs in again, so a leaver would keep access until the token chain ran out; and Entra drops the groups claim above 200 groups.
- **Organization.** If the product serves more than one organization and `org_id` is missing or names an organization it does not know, it must refuse the sign-in. If an instance serves one organization (a common self-hosted case), the product may be set up with that organization and ignore the claim.
- **Email is not proof.** WorkOS passes on the email a company's provider reports and does not check it. Treadle sets `email_verified` itself, from verified domains, before it issues the token.
- **Unknown claims** are ignored, never an error.
- **Sign-out.** The product should accept [OpenID Connect Back-Channel Logout 1.0](https://openid.net/specs/openid-connect-backchannel-1_0.html). Treadle sends a logout token when a person is removed from an organization, on top of the SCIM change. The token names the person by `sub` and carries no `sid`, so the product must end all of that person's sessions. Treadle posts it to the client's `backchannel_logout_uri` and tries again for a day if the product does not answer 200 or 204.

### Connecting an organization

A product that serves many organizations must know which of its tenants an `org_id` belongs to before it accepts a sign-in that carries it. A tenant must never claim an `org_id` by typing it in, and the SCIM feed cannot prove it: whoever holds a tenant's SCIM token can push anything.

- **It starts from a live session.** A person already signed in to the product as an admin of the tenant chooses to connect. The product sends them through sign-in with one more scope, `org_admin`.
- **Treadle says whether they are an admin.** With that scope, the ID token carries `org_admin: true` when the person holds the organization's Admins role. Otherwise the claim is left out.
- **The product ties the two.** Only when `org_admin` is `true`, it ties the token's `org_id` to the tenant of the session that started the sign-in. One tenant for each `org_id`, and one `org_id` for each tenant. It refuses a second tie for either, and it logs and shows who connected and when.
- **This is the one role a token ever carries.** The product reads `org_admin` once, at connect. It must never use it to decide what a person may reach, and must never ask for the scope at an ordinary sign-in.
- A product set up for one organization needs none of this. A self-hoster whose provider cannot send `org_admin` lets an admin choose which claim stands in for it, as with `externalId` below.

## 2. Roles: SCIM 2.0

The product runs a SCIM server ([RFC 7643](https://www.rfc-editor.org/rfc/rfc7643), [RFC 7644](https://www.rfc-editor.org/rfc/rfc7644)) for one organization per base URL, for example `https://{product}/scim/v2/{org}`. Treadle (or a self-hoster's provider) is the client.

### Access

- Over TLS only.
- A bearer token per organization, made by the product and shown once to an admin, who hands it to Treadle. The product stores only a hash of it and lets an admin replace it.

### Endpoints the product must serve

| Endpoint | Methods |
|---|---|
| `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas` | `GET` |
| `/Users` | `POST`, `GET` with `filter` |
| `/Users/{id}` | `GET`, `PUT`, `PATCH`, `DELETE` |
| `/Groups` | `POST`, `GET` with `filter` |
| `/Groups/{id}` | `GET`, `PUT`, `PATCH`, `DELETE` |

Filters: `eq` on `userName` and `externalId` for Users, and on `displayName` and `externalId` for Groups. Nothing more is needed. Bulk, sorting, ETags and `/Me` are not used.

`GET /Groups/{id}` must return `members` unless the request excludes it. Treadle needs that to check its work (see "Timing" below).

### Users

A SCIM User is a person. Treadle pushes every active person of the organization, whether or not they hold a role.

| Attribute | Treadle sends | The product |
|---|---|---|
| `externalId` | the person's OIDC `sub` | links the SCIM User to the person who signs in. |
| `userName` | the person's email | keeps it unique within the organization. |
| `active` | `true` or `false` | see "Removals" below. |
| `emails` | one, `primary: true` | shows it. |
| `name.givenName`, `name.familyName`, `displayName` | when known | shows them. |

The link between the two seams is `externalId` = `sub`. Some providers cannot send that (Entra's `sub` differs per app). So the product must let an admin choose which ID token claim matches `externalId`, with `sub` as the default; for Entra, `oid`.

The product ignores attributes it does not know, and never refuses a request for them.

### Groups are roles

A SCIM Group is a role. Roles are flat: a group never holds a group.

| Attribute | Treadle sends | The product |
|---|---|---|
| `externalId` | the role's stable Treadle id | keys the role on it. |
| `displayName` | the role's label | shows it. A change renames the role and nothing else. |
| `members[].value` | the product's SCIM User `id` of each holder | makes each one a holder. |

- Only people hold roles. A member that is not a SCIM User the product knows is an error (`400`), and nothing in that request is applied.
- A member may be a User who is not active. They hold the role in name and reach nothing until they are active again.
- A `PUT` that leaves out `members` empties the role.
- Treadle always sends `externalId`. Another provider may not. A product may refuse a Group without one (`400`) or take it as a new role, and must never match it to a role it already has by name.
- A new `externalId` is a new role, even if its `displayName` matches an old one. The product must never revive a deleted role by name.

### Removals

These are the rules that keep a leaver out. Each must take effect before the product answers the request, so the next recall already sees it.

| Treadle sends | The product does |
|---|---|
| `PATCH` that removes a member | The person stops holding that role. |
| `PATCH` or `PUT` with `active: false` | The person holds no role and cannot sign in. Their roles come back only if Treadle adds them again. |
| `DELETE /Users/{id}` | As `active: false`, and the person is gone from the organization. |
| `POST /Users` with the `externalId` of a deleted User | The same person comes back, holding no role until Treadle adds them again. |
| `DELETE /Groups/{id}` | The role holds nobody. The product keeps the role itself, so whatever names it still names it, and reaches no one. |

Treadle fails closed. If a company's directory link breaks or is deleted, Treadle empties every role fed by that directory (a `PATCH` that replaces `members` with an empty list) until an admin puts it right.

### Tolerance

Providers write SCIM differently, and a self-hoster's provider talks to the product with no Treadle in between. The product must accept:

- `op` in any case: `add`, `Add`, `ADD`.
- Booleans sent as strings: `"active": "False"` (Entra).
- A member removal written either as `path: "members[value eq \"{id}\"]"` with no value, or as `path: "members"` with a `value` list.
- `PATCH` with no `path`, where `value` is an object of attributes to set.
- A deactivation sent only as `active: false`, never as `DELETE` (Okta never deletes).
- Adding a member who already holds the role, or removing one who does not, as success.

Errors use the SCIM error body ([RFC 7644 §3.12](https://www.rfc-editor.org/rfc/rfc7644#section-3.12)): `400` for a bad request, `401` for a bad token, `404` for an unknown id, `409` when `userName` or `externalId` is already taken. A product may answer `403` when it refuses a request for a limit of its own, such as a plan; Treadle shows that to the organization's admins and keeps trying.

### Timing

- Treadle pushes a change within **60 seconds** of learning of it. A change an admin makes in Treadle is learned at once.
- A change in a company's directory is learned when WorkOS reports it, and that depends on the company's provider: Okta pushes at once; Entra runs on a fixed cycle of about 40 minutes unless an admin provisions one person on demand. Treadle shows each organization which kind it has.
- If a push fails, Treadle retries with back-off and shows the failure to the organization's admins. Until it gets through, the product still has the old state. That is why every removal is also shown as pending in Treadle.
- At least every 6 hours, Treadle reads every role back from the product (`GET /Groups/{id}`) and fixes any difference.

## 3. Not yet

- **Bots as members.** Today only a person holds a role, and an agent reaches what its person reaches.
- **Cross-App Access** (the Identity Assertion JWT authorization grant draft), so approved apps reach a product with no sign-in page. Treadle is the natural issuer for Textor-hosted companies.
- **Shared Signals / CAEP** for revoking sessions in real time. Back-Channel Logout covers sign-out until then.

## Changing this contract

Any change to what a product must accept is a breaking change. It needs Owen's go-ahead, a commit marked `!`, and a new version number at the top of this file.
