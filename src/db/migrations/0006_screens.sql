-- When a person last signed in. A person who never has is shown as invited.
alter table person add column last_sign_in_at timestamptz;

-- A domain an organization says it owns, until a DNS TXT record proves it.
-- A claim blocks nobody: only a verified domain in org_domain counts.
create table domain_claim (
  org_id uuid not null references org(id) on delete cascade,
  domain text not null check (domain = lower(domain)),
  token text not null,
  created_at timestamptz not null default now(),
  checked_at timestamptz,
  primary key (org_id, domain)
);

-- Who gave a person a role, for their own account page.
alter table role_holder add column given_by text;
