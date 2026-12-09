-- A product's SCIM token is kept sealed with a key that lives outside the database.
-- A row made before this holds the plain token until Treadle's next start seals it.
alter table product add column scim_token_sealed text;
alter table product alter column scim_token drop not null;
alter table product add constraint product_token_one check ((scim_token is null) <> (scim_token_sealed is null));
