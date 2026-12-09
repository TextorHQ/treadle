-- One organization is home: the one whoever runs this Treadle belongs to.
-- Its Operators role, an ordinary flat role, is what lets a person see the instance page.
alter table org add column home boolean not null default false;
create unique index org_home on org (home) where home;
alter table role add column operators boolean not null default false;
create unique index role_operators on role (org_id) where operators and deleted_at is null;

-- A Treadle set up before this change: the first organization becomes home,
-- and its admins become its first operators.
update org set home = true where id = (select id from org order by created_at, id limit 1);
insert into role (org_id, label, source, operators)
  select id, 'Operators', 'local', true from org where home;
insert into role_holder (role_id, person_id, given_by)
  select o.id, h.person_id, 'system' from role o
  join role a on a.org_id = o.org_id and a.admins and a.deleted_at is null
  join role_holder h on h.role_id = a.id
  where o.operators;
insert into audit (org_id, actor, action, subject, detail)
  select org_id, 'system', 'role.create', id, '{"label":"Operators"}' from role where operators;
insert into scim_job (product_id, kind, subject_id)
  select p.id, 'role', r.id from product p join role r on r.org_id = p.org_id where r.operators;
