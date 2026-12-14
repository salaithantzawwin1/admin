-- P2-5 (Req 7 / ND-2): the top-band Branch Head step needs its own role so the
-- branch signature is recorded as such. Postgres will not let a new enum value
-- be used in the same transaction that adds it, so the data move lives in the
-- following migration.
ALTER TYPE "RoleName" ADD VALUE 'BRANCH_HEAD';
