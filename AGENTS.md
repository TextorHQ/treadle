# Contributing to this repo

Treadle holds accounts, people, roles and sign-in for every Textor product. People, agents and outside contributors read it, so keep it easy to quote.

- Least privilege. A removal takes effect at once, everywhere.
- Fail closed. If a directory link breaks or a group is deleted, the role holds nobody until someone puts it right.
- Log and show every grant, removal and sync, with who did it.
- Roles are flat. No nesting until a customer proves the need.
- Products reach Treadle only through OpenID Connect, SCIM 2.0 and OAuth 2.1. Never add a private seam a product would depend on.
- No vendor code or settings outside the parts that talk to WorkOS. A product must never need WorkOS.
- Never commit a secret, token or key.
- Pin exact versions everywhere: packages with exact versions, GitHub Actions by commit SHA with the tag in a comment.
- Write by Orwell's six rules: short words, active voice, no stale figures of speech, no jargon, cut what can be cut.
- Changes to what a principle means need a maintainer's approval in the pull request.
- Commits use lowercase Conventional Commits (`feat:`, `fix:`, `docs:`). `CHANGELOG.md` is built from them. A breaking change is marked `!`.
