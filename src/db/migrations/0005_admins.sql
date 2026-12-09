-- Each organization has one Admins role. Holding it is what makes a person an admin.
alter table role add column admins boolean not null default false;
create unique index role_admins on role (org_id) where admins and deleted_at is null;
