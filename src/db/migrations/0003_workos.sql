-- The WorkOS organization that holds this organization's sign-in connection, when it has one.
alter table org add column workos_org_id text unique;
