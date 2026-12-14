-- P3-1 (Req 5 / ND-1): the parallel IT technical review gate signs as its
-- own role (IT_HEAD) so the signature is recorded as such. Postgres will not
-- let a new enum value be used in the same transaction that adds it, so the
-- data move lives in the following migration.
ALTER TYPE "RoleName" ADD VALUE 'IT_HEAD';
