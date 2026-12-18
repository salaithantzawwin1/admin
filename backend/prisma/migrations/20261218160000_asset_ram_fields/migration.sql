-- Asset RAM fields (2026-12-18): make RAM Speed / RAM Type (DDR3/4/5)
-- consistent across fresh, testing and production databases.

-- 1. Seed Desktop / Laptop / Server categories when absent.
INSERT INTO "asset_categories" (id, name, "specFields")
VALUES
  (gen_random_uuid(), 'Desktop', $$[{"key":"cpu","type":"text","label":"CPU","required":true},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"],"required":true},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage","required":true},{"key":"gpu","type":"text","label":"GPU"},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"motherboard","type":"text","label":"Motherboard"},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb),
  (gen_random_uuid(), 'Laptop', $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"gpu","type":"text","label":"GPU"},{"key":"screen","type":"select","label":"Screen","options":["13\"","14\"","15.6\"","17\""]},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb),
  (gen_random_uuid(), 'Server', $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB","128GB","256GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"raid","type":"select","label":"RAID","options":["Yes","No"]},{"key":"os","type":"text","label":"OS"},{"key":"ip_address","type":"text","label":"IP Address"},{"key":"service_tag","type":"text","label":"Service Tag"}]$$::jsonb)
ON CONFLICT (name) DO NOTHING;

-- 2. IT Equipment: full specFields when still null (migration 60 seeds others, not RAM).
UPDATE "asset_categories"
SET "specFields" = $$[{"key":"connection","type":"select","label":"Connection","options":["Wired","Wi-Fi","Wired + Wi-Fi"]},{"key":"os","type":"text","label":"Operating system"},{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"text","label":"RAM"},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"}]$$::jsonb
WHERE lower(name) = 'it equipment' AND "specFields" IS NULL;

-- 3. Desktop / Laptop / Server / IT Equipment: append RAM Speed + RAM Type when missing.
UPDATE "asset_categories"
SET "specFields" = "specFields" || $$[{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]}]$$::jsonb
WHERE lower(name) IN ('desktop','laptop','server','it equipment')
  AND "specFields" IS NOT NULL
  AND "specFields"::text NOT LIKE '%ram_type%';

-- 4. Fill null specFields for existing Desktop/Laptop/Server rows.
UPDATE "asset_categories"
SET "specFields" = $$[{"key":"cpu","type":"text","label":"CPU","required":true},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"],"required":true},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage","required":true},{"key":"gpu","type":"text","label":"GPU"},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"motherboard","type":"text","label":"Motherboard"},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb
WHERE lower(name) = 'desktop' AND "specFields" IS NULL;

UPDATE "asset_categories"
SET "specFields" = $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"gpu","type":"text","label":"GPU"},{"key":"screen","type":"select","label":"Screen","options":["13\"","14\"","15.6\"","17\""]},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb
WHERE lower(name) = 'laptop' AND "specFields" IS NULL;

UPDATE "asset_categories"
SET "specFields" = $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB","128GB","256GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"raid","type":"select","label":"RAID","options":["Yes","No"]},{"key":"os","type":"text","label":"OS"},{"key":"ip_address","type":"text","label":"IP Address"},{"key":"service_tag","type":"text","label":"Service Tag"}]$$::jsonb
WHERE lower(name) = 'server' AND "specFields" IS NULL;

-- 5. Ensure DDR3 is present in any RAM Type options.
UPDATE "asset_categories"
SET "specFields" = replace("specFields"::text, '"options": ["DDR4", "DDR5"]', '"options": ["DDR3", "DDR4", "DDR5"]')::jsonb
WHERE "specFields"::text LIKE '%"DDR4", "DDR5"%';
