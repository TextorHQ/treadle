# Treadle

Accounts, people, roles and sign-in for every Textor product. A company connects its identity provider to Textor once, and every product knows who a person is, which company they belong to, and which roles they hold.

A treadle is the loom pedal that decides which threads lift. What you hold decides what opens.

Status: early. The OpenID Connect provider, organizations, people and roles, sign-in through WorkOS, the SCIM feed to products, directory sync, the admin screens and back-channel logout work; email-code sign-in works; a live WorkOS test comes next. To run it yourself, see [docs/self-hosting.md](docs/self-hosting.md). The plan is in [docs/brief.md](docs/brief.md), and the contract products build against is in [docs/contract.md](docs/contract.md). Docs: [treadle.textorhq.com](https://treadle.textorhq.com).

## What it does

- **Organizations and people.** A company, its verified domains, its members.
- **Sign-in.** The OpenID Connect provider for Textor-hosted products. Behind it, WorkOS handles each company's SAML or OIDC connection.
- **Roles.** Flat roles, either edited by an admin or fed by a company's directory. Never both.
- **The feed.** It pushes who holds what to each product over SCIM 2.0, within a minute of a change.
- **The audit log.** Every grant, removal and sync, with who did it.

## Open standards at every seam

A product talks to Treadle only through OpenID Connect and SCIM 2.0. So a product works the same against Treadle or against a company's own identity provider. Mordant, the first user, works this way.

## License

[GNU Affero General Public License v3.0](LICENSE). Copyright © 2026 Textor and contributors. Client libraries and SDKs, when they exist, will be under Apache 2.0. The Treadle and Textor names and logos are not covered by either license.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Textor works by its [values](https://github.com/TextorHQ/values/blob/main/VALUES.md).
