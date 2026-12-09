-- One live sign-in code per interaction. Only an HMAC of the code is kept, never the code.
create table email_code (
  uid text primary key,
  email text not null,
  org_id uuid not null references org(id) on delete cascade,
  code_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts int not null default 0
);

-- Every code mail sent, so an address gets at most one a minute and five an hour.
create table email_code_send (
  email text not null,
  sent_at timestamptz not null
);
create index email_code_send_email on email_code_send (email, sent_at);
