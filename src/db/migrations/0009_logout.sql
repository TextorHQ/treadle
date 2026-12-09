-- Back-channel logouts to send: one row per product and person until it gets through or runs out of time.
create table logout_job (
  id bigserial primary key,
  client_id text not null,
  person_id uuid not null references person(id) on delete cascade,
  created_at timestamptz not null default now(),
  next_at timestamptz not null default now(),
  attempts int not null default 0,
  last_error text,
  done_at timestamptz
);
create unique index logout_job_pending on logout_job (client_id, person_id) where done_at is null;
create index logout_job_due on logout_job (next_at) where done_at is null;
