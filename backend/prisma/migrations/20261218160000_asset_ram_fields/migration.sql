-- Ensure RAM Speed / RAM Type (DDR3/4/5) exist consistently across environments.

-- 1. Seed common categories that carry RAM fields when absent.
INSERT INTO "asset_categories" (id, name, "specFields")
VALUES
  (gen_random_uuid(), 'Desktop', $$[{"key":"cpu","type":"text","label":"CPU","required":true},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"],"required":true},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage","required":true},{"key":"gpu","type":"text","label":"GPU"},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"motherboard","type":"text","label":"Motherboard"},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb),
  (gen_random_uuid(), 'Laptop', $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"gpu","type":"text","label":"GPU"},{"key":"screen","type":"select","label":"Screen","options":["13\"","14\"","15.6\"","17\""]},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb),
  (gen_random_uuid(), 'Server', $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB","128GB","256GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"raid","type":"select","label":"RAID","options":["Yes","No"]},{"key":"os","type":"text","label":"OS"},{"key":"ip_address","type":"text","label":"IP Address"},{"key":"service_tag","type":"text","label":"Service Tag"}]$$::jsonb)
ON CONFLICT (name) DO NOTHING;

-- 2. Fill missing specFields with full defaults.
UPDATE "asset_categories"
SET "specFields" = CASE lower(name)
  WHEN 'desktop' THEN $$[{"key":"cpu","type":"text","label":"CPU","required":true},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"],"required":true},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage","required":true},{"key":"gpu","type":"text","label":"GPU"},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"motherboard","type":"text","label":"Motherboard"},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb
  WHEN 'laptop' THEN $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"gpu","type":"text","label":"GPU"},{"key":"screen","type":"select","label":"Screen","options":["13\"","14\"","15.6\"","17\""]},{"key":"os","type":"select","label":"OS","options":["Windows 11","Windows 10","Linux","မရှိ"]},{"key":"hostname","type":"text","label":"Hostname"},{"key":"ip_address","type":"text","label":"IP address"},{"key":"mac_address","type":"text","label":"MAC address"}]$$::jsonb
  WHEN 'server' THEN $$[{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"select","label":"RAM","options":["8GB","16GB","32GB","64GB","128GB","256GB"]},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"},{"key":"raid","type":"select","label":"RAID","options":["Yes","No"]},{"key":"os","type":"text","label":"OS"},{"key":"ip_address","type":"text","label":"IP Address"},{"key":"service_tag","type":"text","label":"Service Tag"}]$$::jsonb
  WHEN 'it equipment' THEN $$[{"key":"connection","type":"select","label":"Connection","options":["Wired","Wi-Fi","Wired + Wi-Fi"]},{"key":"os","type":"text","label":"Operating system"},{"key":"cpu","type":"text","label":"CPU"},{"key":"ram","type":"text","label":"RAM"},{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]},{"key":"storage","type":"text","label":"Storage"}]$$::jsonb
END
WHERE lower(name) IN ('desktop','laptop','server','it equipment')
  AND "specFields" IS NULL;

-- 3. Append RAM Speed + RAM Type where missing.
UPDATE "asset_categories"
SET "specFields" = "specFields" || $$[{"key":"ram_speed","type":"text","label":"RAM Speed"},{"key":"ram_type","type":"select","label":"RAM Type","options":["DDR3","DDR4","DDR5"]}]$$::jsonb
WHERE lower(name) IN ('desktop','laptop','server','it equipment')
  AND "specFields" IS NOT NULL
  AND "specFields"::text NOT LIKE '%ram_type%';

-- 4. Ensure DDR3 is present in RAM Type options.
UPDATE "asset_categories"
SET "specFields" = replace("specFields"::text, '"options": ["DDR4", "DDR5"]', '"options": ["DDR3", "DDR4", "DDR5"]')::jsonb
WHERE "specFields"::text LIKE '%"DDR4", "DDR5"%';
