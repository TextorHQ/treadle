# WorkOS

What we checked on WorkOS's own pages on Dec 9, 2026, before opening an account. No account exists yet; opening one needs Owen's yes.

## Prices

From [workos.com/pricing](https://workos.com/pricing):

| Part | Price |
|---|---|
| Single Sign-On | $125 a connection a month for 1–15, $100 for 16–30, $80 for 31–50, $65 for 51–100. Past 100: ask. |
| Directory Sync | Same tiers as Single Sign-On. |
| User management (AuthKit) | Free up to 1 million active users a month, then $2,500 a month for each further million. |
| Audit Logs | $125 a month per SIEM stream; $99 a month per million events kept. |
| Custom domain | $99 a month (sign-in pages, Admin Portal, email sender). |

No base fee. A company that brings both SSO and a directory costs $250 a month at the first tier. The research figure of about $125 per connection was right.

## EU hosting

Not offered on any page we could read. WorkOS's own [data residency article](https://workos.com/blog/data-residency-for-enterprise-saas) calls its cloud service "US-based". The pricing and [security](https://workos.com/security) pages name no region. The only other path is [on-premises deployment](https://workos.com/docs/on-prem-deployment), an enterprise deal with no public price. WorkOS states SOC 2 Type 2 and GDPR compliance.

So a company that needs its sign-in data kept in the EU cannot use Textor hosted with WorkOS. Because Treadle is self-hostable, it can run its own Treadle in the EU without WorkOS, or point products straight at its own provider.

## Terraform

No official provider. The only one is the community [`osodevops/workos`](https://github.com/osodevops/terraform-provider-workos) (MPL-2.0, v1.0.0, published Feb 1, 2026, 15 stars). It manages organizations, SSO connections, directories, webhooks, users and memberships. It does not adopt existing objects; they must be imported. We could not open the Terraform Registry from here to confirm its listing.

Plan: manage the WorkOS environment settings that rarely change (webhooks, redirect URIs) through `TextorHQ/infra` with this provider, pinned to an exact version, only after reading its source. Organizations and connections are customer data, so Treadle creates them through the API, not Terraform.

## Behind our own OpenID Connect provider

Yes. The [Single Sign-On docs](https://workos.com/docs/sso) describe the standalone API as one "for integrating into an existing auth stack". It "acts as authentication middleware and intentionally does not handle user database management". It returns a profile; what happens next is ours. WorkOS says the standalone SSO API "will continue to be supported" ([migration guide](https://workos.com/docs/migrate-standalone-sso)).

So Treadle signs a person in through WorkOS, gets the profile, and issues its own ID token. Products never see WorkOS. Directory Sync is likewise an API and event feed that Treadle reads; products only see SCIM from Treadle.

Profile fields we would use ([reference](https://workos.com/docs/reference/sso/profile)): `id`, `idp_id`, `organization_id`, `connection_id`, `email`, names. WorkOS "does not verify" the email, so Treadle checks it against the organization's verified domains before it sets `email_verified`.

## Directory Sync events

From [the events lifecycle](https://workos.com/docs/directory-sync/understanding-events) and [data syncing](https://workos.com/docs/events/data-syncing):

- Events: `dsync.activated`, `dsync.deleted`; `dsync.user.created|updated|deleted`; `dsync.group.created|updated|deleted`; `dsync.group.user_added|user_removed`.
- Most providers deactivate rather than delete, so a leaver usually arrives as `dsync.user.updated` with `state: inactive`.
- When a whole directory is deleted, only `dsync.deleted` arrives, with no user or group events. Treadle must empty every role that directory fed when it sees it. This is the fail-closed rule.
- The Events API keeps order and can replay; webhooks do not keep order and retry for up to 3 days. WorkOS recommends the Events API for directory events. Treadle should read the Events API, with a webhook only as a nudge to read sooner.
- How fast a removal reaches WorkOS depends on the company's provider. Okta pushes at once. Entra runs about every 40 minutes, and that cannot be changed ([WorkOS on deprovisioning](https://workos.com/blog/scim-directory-sync-deprovisioning-deep-dive)). Treadle's one-minute promise starts when WorkOS reports the change.
