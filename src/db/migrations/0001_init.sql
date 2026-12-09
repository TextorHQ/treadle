-- An organization is a company. Every person and role belongs to one.
create table org (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

-- A domain an organization has proved it owns. Only addresses on these count as verified.
create table org_domain (
  org_id uuid not null references org(id) on delete cascade,
  domain text not null check (domain = lower(domain)),
  verified_at timestamptz,
  primary key (domain)
);

-- A person. Their id is the OpenID Connect subject, so it is never reused.
-- idp_subject is the id their company's provider gives them, when sign-in came from one.
create table person (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references org(id) on delete cascade,
  email text not null,
  name text,
  idp_subject text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (org_id, idp_subject)
);
create unique index person_org_email on person (org_id, lower(email));

-- A role. Flat: a role never holds a role. Its id is stable; label is only what people see.
-- A role is local (an admin edits holders) or fed by a directory, never both.
-- A deleted role keeps its row so nothing can take its place by name.
create table role (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references org(id) on delete cascade,
  label text not null,
  source text not null check (source in ('local', 'directory')),
  directory_group_id text,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  check ((source = 'directory') = (directory_group_id is not null))
);

create table role_holder (
  role_id uuid not null references role(id) on delete cascade,
  person_id uuid not null references person(id) on delete cascade,
  since timestamptz not null default now(),
  primary key (role_id, person_id)
);
create index role_holder_person on role_holder (person_id);

-- Every change, with who made it. Never updated or deleted.
create table audit (
  id bigserial primary key,
  org_id uuid not null references org(id) on delete cascade,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  subject text not null,
  detail jsonb not null default '{}'
);
create index audit_org_at on audit (org_id, at desc);

-- Signing keys and cookie keys, made on first start.
create table secret (
  name text primary key,
  value jsonb not null,
  created_at timestamptz not null default now()
);

-- What the OpenID Connect provider stores: sessions, codes, grants, interactions.
create table oidc_store (
  model text not null,
  id text not null,
  payload jsonb not null,
  grant_id text,
  uid text,
  user_code text,
  expires_at timestamptz,
  consumed_at timestamptz,
  primary key (model, id)
);
create index oidc_store_grant on oidc_store (grant_id);
create index oidc_store_uid on oidc_store (uid);
create index oidc_store_user_code on oidc_store (user_code);
