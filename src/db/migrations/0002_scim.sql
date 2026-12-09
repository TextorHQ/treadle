-- A product an organization uses, and the SCIM server Treadle pushes roles to.
-- The token is the one the product made for this organization.
create table product (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references org(id) on delete cascade,
  name text not null,
  scim_url text not null,
  scim_token text not null,
  created_at timestamptz not null default now()
);

-- The product's SCIM id for each person and role Treadle pushed.
create table scim_link (
  product_id uuid not null references product(id) on delete cascade,
  kind text not null check (kind in ('person', 'role')),
  local_id uuid not null,
  remote_id text not null,
  primary key (product_id, kind, local_id)
);

-- Work to push: one row per product and subject until it gets through.
create table scim_job (
  id bigserial primary key,
  product_id uuid not null references product(id) on delete cascade,
  kind text not null check (kind in ('person', 'role')),
  subject_id uuid not null,
  created_at timestamptz not null default now(),
  next_at timestamptz not null default now(),
  attempts int not null default 0,
  last_error text,
  done_at timestamptz
);
create unique index scim_job_pending on scim_job (product_id, kind, subject_id) where done_at is null;
create index scim_job_due on scim_job (next_at) where done_at is null;
