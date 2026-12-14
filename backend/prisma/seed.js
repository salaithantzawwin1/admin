/* AMS seed: roles + default users (idempotent) */
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');

const prisma = new PrismaClient();

/**
 * Production guard — roles/workflows are seeded everywhere, but demo
 * data (demo users, org data, fleet, rooms, sample items) only in testing.
 * In production only sysadmin is created; set its password via SEED_PASSWORD.
 */
const IS_PROD = (process.env.APP_ENV || '').toLowerCase() === 'production';

const ROLES = [
  ['SYSTEM_ADMIN', 'System Administrator - full technical control'],
  ['ADMINISTRATION', 'Administration office - processes admin requests'],
  ['DEPARTMENT_HEAD', 'Reviews and approves department requests'],
  ['BRANCH_HEAD', 'Signs the top-band purchase requests for a branch'],
  ['IT_HEAD', 'Reviews IT Category purchases (parallel IT technical review gate)'],
  ['PURCHASING', 'Handles quotations, vendors and POs'],
  ['FINANCE', 'Views purchase/invoice/payment information'],
  ['MANAGEMENT', 'Approves high-value requests, views reports'],
  ['MAINTENANCE_COORDINATOR', 'Maintains maintenance records and schedules'],
  ['EMPLOYEE', 'Creates own requests, reads announcements'],
];

/**
 * Seed one approval workflow per (module, amount band) — idempotent.
 * Since Phase 2 (design §8) a module may have several active workflows, each
 * covering an amount band [minAmount, maxAmount] (inclusive, optional); the
 * workflow with neither bound is the module default.
 */
async function seedWorkflow(module, name, bounds = {}, steps = []) {
  let wf = await prisma.approvalWorkflow.findFirst({
    where: { module, minAmount: bounds.minAmount ?? null, maxAmount: bounds.maxAmount ?? null },
  });
  if (!wf) {
    wf = await prisma.approvalWorkflow.create({
      data: { module, name, active: true, minAmount: bounds.minAmount, maxAmount: bounds.maxAmount },
    });
  }
  const stepCount = await prisma.approvalStep.count({ where: { workflowId: wf.id } });
  if (stepCount === 0 && steps.length > 0) {
    await prisma.approvalStep.createMany({
      data: steps.map(([level, roleName]) => ({ workflowId: wf.id, level, roleName, minApprovals: 1 })),
    });
  }
  return wf;
}

/**
 * Default workflows + Purchase Request amount bands (Procurement design §8).
 * Idempotent — runs on EVERY seed in EVERY environment (production included):
 * routing data must exist before the first PR is submitted, and the bands are
 * EXAMPLE thresholds to adjust per company policy by editing the rows.
 */
async function seedWorkflows() {
  // ----- default GENERIC_REQUEST workflow: DEPARTMENT_HEAD → MANAGEMENT -----
  await seedWorkflow('GENERIC_REQUEST', 'General Request Approval', {}, [
    [1, 'DEPARTMENT_HEAD'],
    [2, 'MANAGEMENT'],
  ]);
  console.log('Default workflow seeded.');

  // ----- Car Request workflow: single-step approval by ADMINISTRATION (Plan §6) -----
  await seedWorkflow('CAR_REQUEST', 'Car Request — Administration approval', {}, [[1, 'ADMINISTRATION']]);
  console.log('CAR_REQUEST workflow seeded (L1 ADMINISTRATION).');

  // ----- Meeting Room Request workflow: single-step approval by ADMINISTRATION (same flow as cars) -----
  await seedWorkflow('MEETING_ROOM_REQUEST', 'Meeting Room Request — Administration approval', {}, [[1, 'ADMINISTRATION']]);
  console.log('MEETING_ROOM_REQUEST workflow seeded (L1 ADMINISTRATION).');

  // ----- Office Supply (Inventory) workflow: single-step approval by ADMINISTRATION (Plan §12) -----
  await seedWorkflow('OFFICE_SUPPLY_REQUEST', 'Office Supply Request — Administration approval', {}, [[1, 'ADMINISTRATION']]);
  console.log('OFFICE_SUPPLY_REQUEST workflow seeded (L1 ADMINISTRATION).');

  // ----- Purchase Request amount bands (design §8 — EXAMPLE thresholds,
  //       adjust to company policy by editing/deleting the workflow rows) -----
  const prBands = [
    {
      name: 'Purchase Request — up to 500,000 MMK',
      bounds: { maxAmount: 500000 },
      steps: [[1, 'DEPARTMENT_HEAD']],
    },
    {
      name: 'Purchase Request — 500,001 to 2,000,000 MMK',
      bounds: { minAmount: 500001, maxAmount: 2000000 },
      steps: [
        [1, 'DEPARTMENT_HEAD'],
        [2, 'ADMINISTRATION'],
      ],
    },
    {
      name: 'Purchase Request — 2,000,001 to 10,000,000 MMK',
      bounds: { minAmount: 2000001, maxAmount: 10000000 },
      steps: [
        [1, 'DEPARTMENT_HEAD'],
        [2, 'ADMINISTRATION'],
        [3, 'FINANCE'],
      ],
    },
    {
      name: 'Purchase Request — above 10,000,000 MMK',
      bounds: { minAmount: 10000001 },
      steps: [
        [1, 'DEPARTMENT_HEAD'],
        // ND-2 (P2-5): the top band names the branch head explicitly
        [2, 'BRANCH_HEAD'],
        [3, 'ADMINISTRATION'],
        [4, 'FINANCE'],
        [5, 'MANAGEMENT'],
      ],
    },
  ];
  for (const band of prBands) {
    await seedWorkflow('PURCHASE_REQUEST', band.name, band.bounds, band.steps);
  }
  console.log('PURCHASE_REQUEST amount-band workflows seeded (design §8 examples).');
}

/**
 * Account/Asset foundation master data (R4 final step — design doc §15–17).
 * Idempotent routing/master data — runs on EVERY seed in EVERY environment:
 * the PR form links items to accounts/assets, so the drop-downs must carry
 * real rows, not render empty. Categories come straight from the spec's
 * example lists; accounts reference their category; no assets are invented
 * (asset registration is a later phase — admins add real ones via the UI).
 */
async function seedProcurementMasterData() {
  // ----- Asset categories (Development Spec §16 example list) -----
  const assetCategories = ['Office Equipment', 'IT Equipment', 'Furniture', 'Vehicle', 'Electrical Equipment', 'Air Conditioning', 'Printer / Copier', 'Other'];
  for (const name of assetCategories) {
    await prisma.assetCategory.upsert({ where: { name }, update: {}, create: { name } });
  }
  // ----- Locations (spec §47 seed list mentions Locations; start with HQ) -----
  const locations = ['Head Office — Yangon'];
  for (const name of locations) {
    await prisma.location.upsert({ where: { name }, update: {}, create: { name } });
  }
  // ----- Account categories (Development Spec §17: Asset/Expense/Consumable/...) -----
  const accountCategoryNames = [
    'Expense',
    'Consumable',
    'Asset',
    'Liability',
    'Income',
  ];
  for (const name of accountCategoryNames) {
    await prisma.accountCategory.upsert({ where: { name }, update: {}, create: { name } });
  }
  // ----- Chart of Accounts (spec §17 example list, categorised) -----
  const catByName = Object.fromEntries(accountCategoryNames.map((n) => [n, null]));
  for (const n of accountCategoryNames) {
    catByName[n] = (await prisma.accountCategory.findUnique({ where: { name: n } })).id;
  }
  const accounts = [
    ['ACC-OS-001', 'Office Supplies', 'Expense'],
    ['ACC-COP-CON', 'Copier Consumables', 'Consumable'],
    ['ACC-RM-001', 'Repair & Maintenance', 'Expense'],
    ['ACC-AC-001', 'Aircon Maintenance', 'Expense'],
    ['ACC-IT-001', 'IT Maintenance', 'Expense'],
    ['ACC-OE-001', 'Office Equipment', 'Asset'],
    ['ACC-FUR-001', 'Furniture', 'Asset'],
    ['ACC-UTL-001', 'Utilities', 'Expense'],
    ['ACC-TRV-001', 'Travel', 'Expense'],
    ['ACC-TEL-001', 'Telephone & Internet', 'Expense'],
    ['ACC-PC-001', 'Petty Cash', 'Asset'],
    ['ACC-BANK-001', 'Bank', 'Asset'],
    ['ACC-AP-001', 'Accounts Payable', 'Liability'],
  ];
  const existingAccounts = await prisma.account.count();
  if (existingAccounts === 0) {
    // Seed the example chart of accounts only when the table is empty —
    // after the company starts editing, never resurrect deleted rows.
    await prisma.account.createMany({
      data: accounts.map(([code, name, categoryName]) => ({ code, name, categoryId: catByName[categoryName] })),
    });
    console.log(`Chart of Accounts seeded (${accounts.length} example accounts).`);
  }
  console.log(`Procurement master data: ${assetCategories.length} asset categories, ${accountCategoryNames.length} account categories, ${locations.length} locations.`);
}

async function main() {
  const seedPassword = process.env.SEED_PASSWORD || 'ChangeMe#2026';
  const hash = await bcrypt.hash(seedPassword, 10);

  for (const [name, description] of ROLES) {
    await prisma.role.upsert({
      where: { name },
      update: { description },
      create: { name, description },
    });
  }
  console.log('Roles seeded:', ROLES.length);
  await seedWorkflows();
  await seedProcurementMasterData();

  // GLG ERP §W1 — FINANCE user for the payments e2e (finance1 owns payments.*
  // via DEFAULT_GRANTS). Non-prod only (prod keeps sysadmin alone), and placed
  // BEFORE the demo block so a demo-seeded database still gets it on next boot.
  if (!IS_PROD) {
    const financeUser = { username: 'finance1', fullName: 'Finance Officer (Demo)', roles: ['FINANCE'] };
    const existingFinance = await prisma.user.findUnique({ where: { username: financeUser.username } });
    if (existingFinance) {
      console.log('User exists, skip:', financeUser.username);
    } else {
      await prisma.user.create({
        data: {
          username: financeUser.username,
          fullName: financeUser.fullName,
          passwordHash: hash,
          userRoles: {
            create: financeUser.roles.map((name) => ({ role: { connect: { name } } })),
          },
        },
      });
      console.log('User created:', financeUser.username, '(', financeUser.roles.join('+'), ')');
    }
  }

  if (IS_PROD) {
    console.log('Production mode — skipping demo data seed (only sysadmin + roles + workflows).');
    await prisma.$disconnect();
    return;
  }

  // =============================================================
  // Demo/master data runs ONCE per database. Everything in the
  // demo block below is deletable from the UI (drivers, vehicles,
  // rooms, inventory items…), so re-seeding on every boot would
  // resurrect deleted rows. The seed.demo_data_v1 flag marks the
  // database as seeded. To re-seed demo data deliberately, delete
  // the row: DELETE FROM system_settings WHERE key='seed.demo_data_v1';
  // Roles/users/workflows above/below stay idempotent every boot.
  // =============================================================
  const DEMO_FLAG_KEY = 'seed.demo_data_v1';
  const demoFlag = await prisma.systemSetting.findUnique({ where: { key: DEMO_FLAG_KEY } });
  if (demoFlag) {
    console.log('Demo data already seeded (seed.demo_data_v1) — skipping demo block.');
  } else {
  const users = IS_PROD ? [
    { username: 'sysadmin', fullName: 'System Administrator', roles: ['SYSTEM_ADMIN'] },
  ] : [
    { username: 'sysadmin', fullName: 'System Administrator', roles: ['SYSTEM_ADMIN'] },
    { username: 'admin1', fullName: 'Administration Officer', roles: ['ADMINISTRATION', 'EMPLOYEE'] },
    { username: 'head1', fullName: 'Department Head (Demo)', roles: ['DEPARTMENT_HEAD', 'EMPLOYEE'] },
    { username: 'manager1', fullName: 'Manager (Demo)', roles: ['MANAGEMENT', 'EMPLOYEE'] },
    { username: 'employee1', fullName: 'Employee (Demo)', roles: ['EMPLOYEE'] },
  ];

  for (const u of users) {
    const existing = await prisma.user.findUnique({ where: { username: u.username } });
    if (existing) {
      console.log('User exists, skip:', u.username);
      continue;
    }
    const created = await prisma.user.create({
      data: {
        username: u.username,
        fullName: u.fullName,
        passwordHash: hash,
        userRoles: {
          create: u.roles.map((name) => ({ role: { connect: { name } } })),
        },
      },
    });
    console.log('User created:', created.username);
  }

  // demo organization data
  const branch = await prisma.branch.upsert({
    where: { code: 'HQ' },
    update: {},
    create: { code: 'HQ', name: 'Head Office', address: 'Yangon' },
  });
  const dept = await prisma.department.upsert({
    where: { code: 'ADMIN' },
    update: {},
    create: { code: 'ADMIN', name: 'Administration Department', branchId: branch.id },
  });
  await prisma.department.upsert({
    where: { code: 'IT' },
    update: {},
    create: { code: 'IT', name: 'IT Department', branchId: branch.id },
  });
  await prisma.employee.upsert({
    where: { employeeNo: 'EMP-0001' },
    update: {},
    create: {
      employeeNo: 'EMP-0001',
      fullName: 'Employee (Demo)',
      departmentId: dept.id,
      branchId: branch.id,
      position: 'Staff',
    },
  });
  console.log('Demo org data seeded.');

  // ----- Inventory: seed starter stationery items (idempotent by code) -----
  const inventoryDefaults = [
    { code: 'ITM-0001', name: 'A4 Paper', category: 'PAPER', unit: 'ream', minStock: 10, balance: 40, description: 'Double A / similar, 80gsm' },
    { code: 'ITM-0002', name: 'Ball Pen (Blue)', category: 'STATIONERY', unit: 'pcs', minStock: 50, balance: 120, description: 'Standard office ballpoint' },
    { code: 'ITM-0003', name: 'Ball Pen (Black)', category: 'STATIONERY', unit: 'pcs', minStock: 50, balance: 110, description: 'Standard office ballpoint' },
    { code: 'ITM-0004', name: 'Notebook (A5)', category: 'BOOKS', unit: 'pcs', minStock: 20, balance: 45, description: 'Hard cover, 100 pages' },
    { code: 'ITM-0005', name: 'Stapler', category: 'STATIONERY', unit: 'pcs', minStock: 5, balance: 12, description: 'Medium office stapler' },
    { code: 'ITM-0006', name: 'Staple Pins', category: 'STATIONERY', unit: 'box', minStock: 10, balance: 25, description: '26/6, 1000 pins per box' },
    { code: 'ITM-0007', name: 'File Folder', category: 'STATIONERY', unit: 'pcs', minStock: 30, balance: 80, description: 'Lever arch / box file' },
    { code: 'ITM-0008', name: 'Envelope (A4)', category: 'STATIONERY', unit: 'box', minStock: 5, balance: 15, description: 'Window, 100 pcs per box' },
    { code: 'ITM-0009', name: 'Toner Cartridge', category: 'IT_SUPPLIES', unit: 'pcs', minStock: 4, balance: 6, description: 'HP 85A / compatible' },
    { code: 'ITM-0010', name: 'Instant Coffee', category: 'KITCHEN', unit: 'jar', minStock: 6, balance: 10, description: 'Pantry supply' },
  ];
  for (const item of inventoryDefaults) {
    await prisma.inventoryItem.upsert({ where: { code: item.code }, update: {}, create: item });
  }
  console.log('Inventory items seeded.');

  // ----- Phase 2: give head1 / admin1 / employee1 user accounts a link to employees + departments -----
  // (department heads need a department to approve for; requester needs one too)
  const it = await prisma.department.findUnique({ where: { code: 'IT' } });
  const admin = await prisma.department.findUnique({ where: { code: 'ADMIN' } });
  const h1 = await prisma.user.findUnique({ where: { username: 'head1' } });
  const a1 = await prisma.user.findUnique({ where: { username: 'admin1' } });
  const e1 = await prisma.user.findUnique({ where: { username: 'employee1' } });

  const headEmp = await prisma.employee.upsert({
    where: { employeeNo: 'EMP-0002' },
    update: { userId: h1?.id, departmentId: it?.id },
    create: { employeeNo: 'EMP-0002', fullName: 'Department Head (Demo)', position: 'Head', departmentId: it?.id, userId: h1?.id },
  });
  await prisma.department.update({ where: { code: 'IT' }, data: { headEmployeeId: headEmp.id } });

  await prisma.employee.upsert({
    where: { employeeNo: 'EMP-0003' },
    update: { userId: a1?.id, departmentId: admin?.id },
    create: { employeeNo: 'EMP-0003', fullName: 'Administration Officer', position: 'Officer', departmentId: admin?.id, userId: a1?.id },
  });
  await prisma.employee.upsert({
    where: { employeeNo: 'EMP-0004' },
    update: { userId: e1?.id, departmentId: it?.id },
    create: { employeeNo: 'EMP-0004', fullName: 'Employee (Demo)', position: 'Staff', departmentId: it?.id, userId: e1?.id },
  });
  console.log('Demo user-employee links seeded.');

  // ----- Phase 3: sample fleet -----
  const drivers = [
    { name: 'U Aung Kyaw', phone: '09-450001111', licenseNo: 'DL-12345' },
    { name: 'U Zaw Zaw', phone: '09-450002222', licenseNo: 'DL-12346' },
  ];
  const driverIds = {};
  for (const d of drivers) {
    const existing = await prisma.driver.findFirst({ where: { name: d.name } });
    driverIds[d.name] = existing
      ? existing.id
      : (await prisma.driver.create({ data: d })).id;
  }

  const vehicles = [
    { vehicleNo: 'YGN-1234', vehicleType: 'SEDAN', brandModel: 'Toyota Corolla', capacity: 4, driverName: 'U Aung Kyaw', currentMileage: 45200 },
    { vehicleNo: 'YGN-5678', vehicleType: 'SUV', brandModel: 'Toyota Land Cruiser', capacity: 7, driverName: 'U Zaw Zaw', currentMileage: 88300 },
    { vehicleNo: 'YGN-9012', vehicleType: 'PICKUP', brandModel: 'Hilux Revo', capacity: 2, driverName: null, currentMileage: 30150 },
  ];
  for (const v of vehicles) {
    const existing = await prisma.vehicle.findUnique({ where: { vehicleNo: v.vehicleNo } });
    if (!existing) {
      await prisma.vehicle.create({
        data: {
          vehicleNo: v.vehicleNo,
          vehicleType: v.vehicleType,
          brandModel: v.brandModel,
          capacity: v.capacity,
          driverId: v.driverName ? driverIds[v.driverName] : null,
          currentMileage: v.currentMileage,
        },
      });
    }
  }
  console.log('Sample fleet seeded.');

  // ----- Meeting rooms: default rooms for the Meeting Room Request flow -----
  const rooms = [
    { name: 'Meeting Room A', location: 'Head Office — 2nd Floor', capacity: 10, facilities: 'TV, Whiteboard, Conference phone' },
    { name: 'Meeting Room B', location: 'Head Office — 2nd Floor', capacity: 6, facilities: 'TV, Whiteboard' },
    { name: 'Board Room', location: 'Head Office — 5th Floor', capacity: 20, facilities: 'Projector, Conference phone, AC' },
  ];
  for (const r of rooms) {
    await prisma.meetingRoom.upsert({ where: { name: r.name }, update: {}, create: r });
  }
  console.log('Meeting rooms seeded.');

  // mark demo data as seeded — see the note at the top of this block
  await prisma.systemSetting.create({ data: { key: DEMO_FLAG_KEY, value: 'done' } });
  console.log('Demo data flag set (seed.demo_data_v1).');
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch((e) => {
    console.error(e);
    prisma.$disconnect();
    process.exit(1);
  });
