-- The WorkOS directory that feeds a directory role, so losing the directory empties its roles.
alter table role add column directory_id text;
create index role_directory on role (directory_id) where directory_id is not null;
