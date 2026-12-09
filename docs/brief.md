# Brief

Where Treadle starts. The full handoff, with the research behind it, is in Owen's notes: "Handoff: a Textor identity and roles project" (Dec 9, 2026).

## The ask

One Textor project owns accounts, people, roles and sign-in for every Textor product. It holds the WorkOS setup. Mordant is its first user. Nothing about WorkOS goes into Mordant.

## Principles

1. **Least privilege.** If a person leaves a role, what the role holds is gone for them at once, everywhere.
2. **Fail closed.** A broken directory link or a deleted group leaves the role holding nobody until someone puts it right.
3. **Authentication and authorization are core,** not an add-on.
4. **Nothing is hidden.** Every grant, removal and sync is logged and shown, with who did it.
5. **Less is more.** Roles are flat.
6. **Open standards at every seam:** OpenID Connect, SCIM 2.0, OAuth 2.1.
7. **Textor's [values](https://github.com/TextorHQ/values/blob/main/VALUES.md)** apply.

## What Treadle owns

- Organizations, their verified domains, members and account level.
- Sign-in: the OpenID Connect provider for Textor-hosted products, with WorkOS behind it for each company's SAML or OIDC connection and email sign-in for small accounts.
- Roles and who holds them. A role is either local (an admin edits it) or fed by a directory through WorkOS Directory Sync, never both. Each role has a stable id; a rename changes only its label; a deleted role's name is never reused.
- The feed to products: who holds what, as it changes.
- The WorkOS account and settings, through `TextorHQ/infra` as far as possible.
- An exportable audit log.

## The contract with products

1. **Sign-in, OpenID Connect.** The product is a relying party with one issuer. It needs a stable subject, an email and the organization.
2. **Roles, SCIM 2.0.** The product runs a SCIM server for Users and Groups. Treadle is the SCIM client. A pushed group becomes a role, keyed on its external id. A removal reaches the product within about a minute. Sign-in claims alone are not enough, because an agent never signs in again.

A self-hoster points the same two seams at their own provider (Keycloak, Okta, Entra).

## First steps

1. Verify on the live pages: WorkOS prices, EU hosting, Terraform support, and whether standalone SSO and Directory Sync sit behind our own OIDC provider.
2. Write the contract as a short spec: the OIDC claims and SCIM profile a Textor product must accept.
3. Build the smallest working path: one organization, one WorkOS connection, sign-in to Mordant, one directory group that becomes a Mordant role, and a removal that stops a recall.

## Decisions

- **Host:** Treadle runs at `treadle.textorhq.com` for now (Owen, Dec 9, 2026).
- **Issuer host:** Textor hosted signs people in at `id.textorhq.com` (Textor project, Dec 9, 2026). The docs took `treadle.textorhq.com`, and an issuer can never move once products key people on it, so it gets a name tied to no one product. Not live yet.
- **Self-hosting:** Treadle is self-hostable from the start (Owen, Dec 9, 2026). WorkOS is an optional plug-in for company sign-in and directories; a self-hoster can run Treadle without it.
- **Admin screens:** the screens for people, roles and sign-in live in Treadle, and each product links to them (Owen, Dec 9, 2026). A self-hoster who skips Treadle manages roles in their own provider.
- **Mordant's seams are free:** open source Mordant keeps OpenID Connect sign-in and SCIM free (Owen, Dec 9, 2026). Role holding is part of its security model, so no self-hoster removes leavers by hand.
- **Operators:** whoever holds the home organization's Operators role runs the Treadle itself and sees the instance page (Owen, Dec 9, 2026). The first organization made is home.
- **Picking an organization:** a person in more than one organization picks it at Treadle sign-in, and the token carries it, so products need no switcher (Owen, Dec 9, 2026).
- **Guests wait:** an organization cannot add people from other companies until a customer asks (Owen, Dec 9, 2026). A domain belongs to one organization, so today each email has one organization and the picker never shows. With guests, sign-in would offer each organization where an active person has the same proven email.

## Open questions for Owen

- Bots as members, later.

## Guardrails

- Opening a WorkOS account, or anything that costs money, needs Owen's yes for that exact action.
- Tags, releases and breaking changes need his go-ahead.
- Never ask Owen to paste a token or password.
