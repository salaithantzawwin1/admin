import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { NumberingService } from '../numbering/numbering.service';
import { PermissionsService } from '../auth/permissions.service';
import { PERMISSIONS } from '../auth/permissions';
import { Actor } from '../org/org.service';

/** What the money bought — mirrors the asset cost ledger's kinds. */
const COST_KINDS = ['SERVICE', 'REPAIR', 'PART', 'CONSUMABLE', 'PURCHASE', 'OTHER'] as const;
const MAINTENANCE_TYPES = ['PREVENTIVE', 'CORRECTIVE', 'INSPECTION', 'WARRANTY_SERVICE', 'EMERGENCY'] as const;

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * "Administration Spend" — ONE entry for money that leaves the office.
 *
 * Before this, the same kyat had to be typed in three places (petty cash, the
 * asset's history, the service log) and the third one was usually forgotten,
 * which is how "paid but not recorded" gaps appear. Here one submission writes,
 * inside a single database transaction:
 *
 *   • petty cash EXPENSE (when the money came out of the float)
 *   • the asset cost row that attributes the money to the machine
 *   • optionally the maintenance record for that machine (history + next due)
 *   • optionally stock issued from the store to that machine
 *
 * Double counting is refused rather than silently allowed: stock issued from
 * the store was already paid for when it was bought, so such an entry carries
 * no amount — recording both would put the same money on the asset twice.
 *
 * A SECOND entry for the same spend is refused too. A retry (double click,
 * lost response, operator re-sends) writes nothing new: an identical money
 * row — same date, amount, payee, description and account, paid from petty
 * cash, already in the ledger — answers 409 before any number is allocated.
 * The same tripwire guards the standalone fuel fill (same vehicle, date,
 * litres, amount and odometer) and is applied by the Fleet shortcut as well.
 * Only an exact repeat trips it: two genuinely separate same-day purchases
 * from the same shop are still recorded (differing description or amount),
 * and an entry paid from OTHER has no ledger row to match against.
 */
@Injectable()
export class SpendingService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private permissions: PermissionsService,
  ) {}

  /**
   * Per-part permission check (plan §၆ ခ). The controller gate only asks for
   * money OR asset rights, so each part this submission would write is
   * re-checked here, before any number is allocated:
   *  - petty-cash ledger row → pettycash.manage
   *  - stock issue / purchase → inventory.manage
   *  - vehicle fuel fill → fleet.manage or pettycash.manage (the same pair
   *    FleetService.addVehicleFuelFill accepts for a standalone fill)
   */
  private async assertPartPermissions(
    actor: Actor,
    parts: { pettyCash: boolean; stock: boolean; vehicle: boolean },
  ) {
    if (!parts.pettyCash && !parts.stock && !parts.vehicle) return;
    const mine = await this.permissions.forUser(actor.userId);
    if (parts.pettyCash && !mine.includes(PERMISSIONS.PETTYCASH_MANAGE)) {
      throw new ForbiddenException('Petty cash rights (pettycash.manage) are needed to pay a spend from petty cash');
    }
    if (parts.stock && !mine.includes(PERMISSIONS.INVENTORY_MANAGE)) {
      throw new ForbiddenException('Inventory rights (inventory.manage) are needed to move stock in a spend entry');
    }
    if (parts.vehicle && !(mine.includes(PERMISSIONS.FLEET_MANAGE) || mine.includes(PERMISSIONS.PETTYCASH_MANAGE))) {
      throw new ForbiddenException('Fleet rights (fleet.manage) are needed to record a vehicle expense');
    }
  }

  /**
   * The one spend this submission would repeat, if it is already recorded:
   *  - money entries: the EXPENSE row with the same date to the day, amount,
   *    payee, description and account (a petty-cash row is the only ledger
   *    row an entry can collide with);
   *  - fuel fills: the FUEL fill with the same vehicle, date, litres and
   *    amount (odometer compared only when both sides carry one).
   * A stock purchase's money is priced from its lines, so the same rows are
   * compared for it too — the purchase history itself has no dedupe key.
   */
  private async assertNotDuplicate(
    data: {
      date: Date; paidFrom: string; amount: number; payee?: string;
      description?: string; accountId?: string; purchaseLines?: { itemId: string; quantity: number; unitPrice?: number }[];
      fuel?: { vehicleId?: string; litres?: number; odometerKm?: number; kind?: 'FUEL' | 'REPAIR' } | null;
      stockLines?: { itemId: string; quantity: number }[];
      assetId?: string;
      /** a service log rides on this entry: a repeat is reported as a service record */
      service?: boolean;
      allowDuplicate?: boolean;
    },
    env: { money: number; purchaseValue: number; supplierName: string | null },
  ) {
    if (data.allowDuplicate) return;
    const dayStart = new Date(Date.UTC(data.date.getUTCFullYear(), data.date.getUTCMonth(), data.date.getUTCDate()));
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const sameDay = { date: { gte: dayStart, lt: dayEnd } };

    if (data.fuel?.vehicleId) {
      const kind = data.fuel.kind === 'REPAIR' ? 'REPAIR' : 'FUEL';
      const litres = data.fuel.litres != null ? Number(data.fuel.litres) : null;
      const fills = await this.prisma.carExpense.findMany({
        where: { vehicleId: data.fuel.vehicleId, type: kind, tripId: null, expenseDate: sameDay.date },
        select: { id: true, amount: true, litres: true, odometerKm: true, expenseDate: true },
      });
      const hit = fills.find((f) =>
        Number(f.amount) === data.amount &&
        (litres == null ? f.litres == null : f.litres != null && Number(f.litres) === litres) &&
        (data.fuel?.odometerKm == null || f.odometerKm == null || f.odometerKm === data.fuel.odometerKm));
      if (hit) {
        const label = kind === 'REPAIR' ? 'repair' : 'fuel fill';
        throw new ConflictException(
          `This ${label} looks already recorded: ${data.amount.toLocaleString()} on ${data.date.toISOString().slice(0, 10)}` +
          `${litres != null ? `, ${litres} L` : ''} for this vehicle. If it is a genuinely separate entry, submit again with "allowDuplicate": true.`,
        );
      }
      return;
    }

    // stock issues taken from the store: the same units issued again today
    // through the manual issue-to-asset route (or a repeat Spend Entry) must
    // not move twice. Matches on item + asset + quantity only, deliberately
    // NOT on the ledger reference: the two routes write different reference
    // text ("Spend entry PC-… — AST-…" vs the operator note / "Issued to
    // AST-…"), so a reference match can never see the cross-route repeat.
    if (data.stockLines?.length) {
      for (const line of data.stockLines) {
        const rows = await this.prisma.stockTransaction.findMany({
          where: {
            itemId: line.itemId,
            assetId: data.assetId ?? undefined,
            type: 'ISSUE',
            quantity: -line.quantity,
            createdAt: { gte: dayStart, lt: dayEnd },
          },
          select: { id: true },
          take: 1,
        });
        if (rows.length) {
          throw new ConflictException(
            `This looks like the same stock issue already recorded: ${line.quantity} x this item to this asset today. ` +
            `If the units were handed over again, submit again with "allowDuplicate": true.`,
          );
        }
      }
      // A combined entry (stock handed out AND money paid) must run the
      // money check below as well - only fall through when there is no
      // money to check. create() currently rejects amount>0 with stock,
      // but the guard must not silently skip the money part if that rule
      // ever changes.
    }

    if (data.paidFrom !== 'PETTY_CASH' || !(env.money > 0)) return;
    const payee = data.payee?.trim() || env.supplierName || null;
    const description = data.description?.trim() || null;
    const rows = await this.prisma.pettyCashTransaction.findMany({
      where: {
        type: 'EXPENSE',
        ...sameDay,
        amount: env.money,
        payee: payee ?? undefined,
        description: description ?? undefined,
        accountId: data.accountId || undefined,
        ...(data.accountId ? {} : { accountId: null }),
      },
      select: { id: true, code: true, date: true },
      take: 1,
    });
    if (rows.length) {
      const what = data.service ? 'service' : 'spend';
      throw new ConflictException(
        `This looks like the same ${what} already recorded as ${rows[0].code}: ` +
        `${env.money.toLocaleString()} on ${data.date.toISOString().slice(0, 10)}` +
        `${payee ? ` to ${payee}` : ''}${description ? ` — "${description}"` : ''}. ` +
        `If it is a genuinely separate ${data.service ? 'job' : 'spend'}, submit again with "allowDuplicate": true.`,
      );
    }
  }

  async create(data: {
    date?: string; description?: string; amount?: number; payee?: string;
    accountId?: string; supplierId?: string; paidFrom?: string;
    assetId?: string; costKind?: string;
    maintenance?: { type?: string; problem?: string; workDone?: string; nextDueDate?: string };
    /** Standalone vehicle fuel fill in the same entry: vehicleId required, litres + odometerKm optional. */
    fuel?: { vehicleId?: string; litres?: number; odometerKm?: number };
    /** Standalone vehicle repair in the same entry: vehicleId required, odometerKm optional. */
    repair?: { vehicleId?: string; odometerKm?: number };
    stockLines?: { itemId: string; quantity: number }[];
    /** Bought into the store this time: [{ itemId, quantity, unitPrice }]. */
    purchaseLines?: { itemId: string; quantity: number; unitPrice?: number }[];
    /** Set only after the operator confirms a genuinely separate repeat — a
     *  double-clicked or retried submission must never send this. */
    allowDuplicate?: boolean;
  }, actor: Actor) {
    const stockLines = Array.isArray(data.stockLines) ? data.stockLines : [];
    const fuel = data.fuel && typeof data.fuel === 'object' ? data.fuel : null;
    const repair = data.repair && typeof data.repair === 'object' ? data.repair : null;
    // A single entry records one vehicle expense: either a fuel fill or a repair,
    // never both — reject up front rather than silently dropping one of them.
    if (fuel && repair) {
      throw new BadRequestException('Record either a fuel fill or a repair, not both');
    }
    const vehicleExpense = fuel
      ? { ...fuel, kind: 'FUEL' as const }
      : repair
        ? { ...repair, kind: 'REPAIR' as const, litres: undefined }
        : null;
    const purchaseLines = Array.isArray(data.purchaseLines) ? data.purchaseLines : [];
    const amount = Number(data.amount ?? 0);
    const paidFrom = String(data.paidFrom ?? 'PETTY_CASH').toUpperCase();
    if (!['PETTY_CASH', 'OTHER'].includes(paidFrom)) {
      throw new BadRequestException('paidFrom must be PETTY_CASH or OTHER');
    }
    if (vehicleExpense && stockLines.length) {
      throw new BadRequestException('A vehicle expense cannot be combined with stock from the store — record it on its own entry');
    }
    if (vehicleExpense && purchaseLines.length) {
      throw new BadRequestException('Buying stock and recording a vehicle expense are separate entries — record the purchase, then the vehicle expense');
    }
    if (vehicleExpense) {
      if (!vehicleExpense.vehicleId) throw new BadRequestException('Pick the vehicle');
      if (!amount || !(amount > 0)) throw new BadRequestException('Enter the amount spent');
      if (vehicleExpense.kind === 'FUEL' && vehicleExpense.litres != null && (!Number.isFinite(Number(vehicleExpense.litres)) || Number(vehicleExpense.litres) <= 0)) {
        throw new BadRequestException('Litres must be a positive number');
      }
      if (vehicleExpense.odometerKm != null && (!Number.isInteger(vehicleExpense.odometerKm) || vehicleExpense.odometerKm < 0)) {
        throw new BadRequestException('Odometer must be a whole number of kilometres');
      }
    }
    if (stockLines.length && amount > 0) {
      throw new BadRequestException(
        'Stock taken from the store was already paid for when it was bought — record the usage without an amount',
      );
    }
    if (purchaseLines.length && stockLines.length) {
      throw new BadRequestException('Buying stock and using stock are separate entries — record the purchase, then issue it');
    }
    if (!stockLines.length && !purchaseLines.length && !(amount > 0)) {
      throw new BadRequestException('Enter the amount spent, or the stock being used');
    }
    // buying into the store: the lines price the money when no total is typed
    const purchaseValue = round2(purchaseLines.reduce((s, l) => s + Number(l.unitPrice ?? 0) * l.quantity, 0));
    const money = amount > 0 ? amount : purchaseValue;
    const date = data.date ? new Date(data.date) : new Date();
    if (Number.isNaN(date.getTime())) throw new BadRequestException('Invalid date');

    const costKind = String(data.costKind ?? 'OTHER').toUpperCase();
    if (money > 0 && !(COST_KINDS as readonly string[]).includes(costKind)) {
      throw new BadRequestException(`Unknown cost kind "${data.costKind}" (${COST_KINDS.join(', ')})`);
    }

    // per-part permissions: the money row, the stock move and the fuel fill
    // each need their own right — checked before anything is allocated or written
    await this.assertPartPermissions(actor, {
      pettyCash: paidFrom === 'PETTY_CASH' && money > 0,
      stock: stockLines.length > 0 || purchaseLines.length > 0,
      vehicle: !!vehicleExpense,
    });

    // references are resolved up front so a bad id fails before anything is written
    let asset: { id: string; assetCode: string; name: string } | null = null;
    if (data.assetId) {
      asset = await this.prisma.asset.findUnique({
        where: { id: data.assetId }, select: { id: true, assetCode: true, name: true },
      });
      if (!asset) throw new BadRequestException('Unknown asset');
    }
    if (data.accountId) {
      const account = await this.prisma.account.findUnique({ where: { id: data.accountId } });
      if (!account) throw new BadRequestException('Unknown account');
    }
    let supplierName: string | null = null;
    if (data.supplierId) {
      const supplier = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
      if (!supplier) throw new BadRequestException('Unknown supplier');
      supplierName = supplier.name;
    }
    let vehicle: { id: string; vehicleNo: string; currentMileage: number } | null = null;
    if (vehicleExpense) {
      vehicle = await this.prisma.vehicle.findUnique({
        where: { id: vehicleExpense.vehicleId },
        select: { id: true, vehicleNo: true, currentMileage: true },
      });
      if (!vehicle) throw new BadRequestException('Unknown vehicle');
      // odometer guard only for fuel fills (mileage must not go backwards)
      if (vehicleExpense.kind === 'FUEL' && vehicleExpense.odometerKm != null) {
        const lastFill = await this.prisma.carExpense.findFirst({
          where: { vehicleId: vehicle.id, type: 'FUEL', tripId: null, odometerKm: { not: null } },
          orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
          select: { odometerKm: true, expenseDate: true },
        });
        if (lastFill?.odometerKm != null && date >= lastFill.expenseDate && vehicleExpense.odometerKm < lastFill.odometerKm) {
          throw new BadRequestException(
            `Odometer (${vehicleExpense.odometerKm.toLocaleString()} km) is less than the last fuel fill (${lastFill.odometerKm.toLocaleString()} km)`,
          );
        }
      }
    }
    for (const line of stockLines) {
      if (!line?.itemId) throw new BadRequestException('Every stock line needs an item');
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
        throw new BadRequestException('Stock quantity must be a positive whole number');
      }
      if (!asset) throw new BadRequestException('Stock can only be issued to a named asset');
    }
    for (const line of purchaseLines) {
      if (!line?.itemId) throw new BadRequestException('Every purchase line needs an item');
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
        throw new BadRequestException('Purchase quantity must be a positive whole number');
      }
      if (!Number.isFinite(Number(line.unitPrice ?? 0)) || Number(line.unitPrice ?? 0) < 0) {
        throw new BadRequestException('Purchase unit price must be zero or more');
      }
    }
    if (purchaseLines.length && asset) {
      throw new BadRequestException('A purchase into the store cannot also be charged to an asset — issue it to the asset when it is used');
    }
    const mType = data.maintenance
      ? String(data.maintenance.type ?? 'CORRECTIVE').toUpperCase()
      : null;
    if (mType && !(MAINTENANCE_TYPES as readonly string[]).includes(mType)) {
      throw new BadRequestException(`Unknown maintenance type "${data.maintenance?.type}"`);
    }
    if (data.maintenance && !asset) {
      throw new BadRequestException('A service log needs the asset it was done on');
    }
    const nextDueDate = data.maintenance?.nextDueDate ? new Date(data.maintenance.nextDueDate) : null;
    if (nextDueDate && Number.isNaN(nextDueDate.getTime())) {
      throw new BadRequestException('Next service date is not a valid date');
    }

    // duplicate tripwire: an identical repeat is refused BEFORE any number is
    // allocated, so a retry leaves no gap in the PC/MRC sequences either
    await this.assertNotDuplicate(
      {
        date, paidFrom, amount, payee: data.payee, description: data.description,
        accountId: data.accountId, fuel: vehicleExpense, stockLines, assetId: data.assetId,
        service: !!data.maintenance, allowDuplicate: data.allowDuplicate,
      },
      { money, purchaseValue, supplierName },
    );

    // Codes are allocated BEFORE the transaction: NumberingService opens its own
    // transaction, and nesting one inside another would hold two connections for
    // the same work.
    const pcCode = paidFrom === 'PETTY_CASH' && money > 0
      ? await this.numbering.next('PC')
      : null;
    const mrcCode = mType ? await this.numbering.next('MRC', date, 2) : null;

    const result = await this.prisma.$transaction(async (tx) => {
      const out: {
        pettyCash: any; assetCost: any; maintenance: any;
        stock: { itemId: string; itemCode: string; quantity: number; balanceAfter: number }[];
        vehicleExpense: any;
        purchases: { itemId: string; itemCode: string; quantity: number; balanceAfter: number }[];
      } = { pettyCash: null, assetCost: null, maintenance: null, stock: [], purchases: [], vehicleExpense: null };

      // 1. the money itself
      if (pcCode) {
        out.pettyCash = await tx.pettyCashTransaction.create({
          data: {
            code: pcCode,
            date,
            type: 'EXPENSE',
            amount: money,
            // never the raw supplier id — the ledger prints this column
            payee: data.payee?.trim() || supplierName || undefined,
            accountId: data.accountId || undefined,
            description: data.description?.trim() || undefined,
            createdById: actor.userId,
          },
        });
      }

      // 2. attribute the money to the machine (never alongside a stock issue)
      if (asset && money > 0 && !stockLines.length && !purchaseLines.length && !vehicleExpense) {
        out.assetCost = await tx.assetCost.create({
          data: {
            assetId: asset.id,
            date,
            kind: costKind,
            amount,
            accountId: data.accountId || undefined,
            supplierId: data.supplierId || undefined,
            description: data.description?.trim() || undefined,
            sourceType: out.pettyCash ? 'PETTY_CASH' : 'MANUAL',
            sourceId: out.pettyCash?.id ?? null,
            createdById: actor.userId,
          },
        });
      }

      // 2b. the vehicle expense itself — a FUEL or REPAIR CarExpense with no
      // trip, so it counts in fleet expense totals. The description carries
      // the petty-cash code so the two rows can be traced.
      if (vehicleExpense && vehicle) {
        const baseDesc = data.description?.trim();
        const kind = vehicleExpense.kind;
        out.vehicleExpense = await tx.carExpense.create({
          data: {
            vehicleId: vehicle.id,
            tripId: null,
            type: kind,
            amount: new Prisma.Decimal(money),
            litres: kind === 'FUEL' && vehicleExpense.litres != null ? new Prisma.Decimal(Number(vehicleExpense.litres)) : null,
            odometerKm: vehicleExpense.odometerKm ?? null,
            description: baseDesc
              ? baseDesc
              : kind === 'FUEL'
                ? `Fuel — ${vehicle.vehicleNo}${pcCode ? ` · ${pcCode}` : ''}`
                : `Repair — ${vehicle.vehicleNo}${pcCode ? ` · ${pcCode}` : ''}`,
            expenseDate: date,
            createdById: actor.userId,
            // P2-1: direct link to the petty-cash row that paid for this fill/
            // repair (null when paid from another source)
            pettyCashId: out.pettyCash?.id ?? null,
          },
        });
        if (vehicleExpense.odometerKm != null && vehicleExpense.odometerKm > (vehicle.currentMileage ?? 0)) {
          await tx.vehicle.update({ where: { id: vehicle.id }, data: { currentMileage: vehicleExpense.odometerKm } });
        }
      }

      // 3. the service log (cost 0 — the money above is the cost)
      if (asset && mrcCode) {
        out.maintenance = await tx.maintenanceRecord.create({
          data: {
            code: mrcCode,
            assetId: asset.id,
            type: mType as string,
            status: 'COMPLETED',
            date,
            problem: data.maintenance?.problem?.trim() || undefined,
            workDone: data.maintenance?.workDone?.trim() || data.description?.trim() || undefined,
            vendorId: data.supplierId || undefined,
            costParts: 0,
            costLabor: 0,
            costOther: 0,
            nextDueDate: nextDueDate ?? undefined,
            createdById: actor.userId,
          },
        });
      }

      // 4. stock handed to the machine
      for (const line of stockLines) {
        const rows = await tx.$queryRaw<Array<{ id: string; balance: number; code: string; name: string; unit: string; lastUnitPrice: unknown }>>`
          SELECT id, balance, code, name, unit, "lastUnitPrice" FROM inventory_items WHERE id = ${line.itemId}::uuid FOR UPDATE`;
        const item = rows[0];
        if (!item) throw new NotFoundException('Item not found');
        const newBalance = item.balance - line.quantity;
        if (newBalance < 0) {
          throw new ConflictException(`Insufficient stock for ${item.name} — balance ${item.balance}, requested ${line.quantity}`);
        }
        await tx.inventoryItem.update({ where: { id: item.id }, data: { balance: newBalance } });
        const stockTx = await tx.stockTransaction.create({
          data: {
            itemId: item.id,
            type: 'ISSUE',
            quantity: -line.quantity,
            balanceAfter: newBalance,
            reference: `Spend entry${out.pettyCash ? ` ${pcCode}` : ''} — ${asset?.assetCode ?? ''}`.trim(),
            assetId: asset?.id,
            purpose: mrcCode ? 'MAINTENANCE' : 'ASSET_USE',
            createdById: actor.userId,
          },
        });
        const unitPrice = item.lastUnitPrice != null ? Number(item.lastUnitPrice) : 0;
        if (unitPrice > 0) {
          await tx.assetCost.create({
            data: {
              assetId: asset?.id as string,
              date,
              kind: 'CONSUMABLE',
              amount: round2(unitPrice * line.quantity),
              quantity: line.quantity,
              supplierId: data.supplierId || undefined,
              description: `${item.name} × ${line.quantity} ${item.unit} — ${item.code}`,
              sourceType: 'STOCK_ISSUE',
              sourceId: stockTx.id,
              createdById: actor.userId,
            },
          });
        }
        out.stock.push({ itemId: item.id, itemCode: item.code, quantity: line.quantity, balanceAfter: newBalance });
      }

      // 5. stock bought into the store, against the same account
      for (const line of purchaseLines) {
        const rows = await tx.$queryRaw<Array<{ id: string; balance: number; code: string; name: string }>>`
          SELECT id, balance, code, name FROM inventory_items WHERE id = ${line.itemId}::uuid FOR UPDATE`;
        const item = rows[0];
        if (!item) throw new NotFoundException('Item not found');
        const unitPrice = round2(Number(line.unitPrice ?? 0));
        const newBalance = item.balance + line.quantity;
        await tx.inventoryItem.update({
          where: { id: item.id },
          data: { balance: newBalance, ...(unitPrice > 0 ? { lastUnitPrice: unitPrice } : {}) },
        });
        await tx.stockTransaction.create({
          data: {
            itemId: item.id,
            type: 'PURCHASE',
            quantity: line.quantity,
            balanceAfter: newBalance,
            reference: `Purchase${out.pettyCash ? ` ${pcCode}` : ''} — ${data.description?.trim() || item.name}`,
            ...(unitPrice > 0 ? { unitPrice } : {}),
            ...(data.supplierId ? { supplierId: data.supplierId } : {}),
            ...(data.accountId ? { accountId: data.accountId } : {}),
            ...(out.pettyCash ? { pettyCashId: out.pettyCash.id } : {}),
            purpose: 'PURCHASE',
            createdById: actor.userId,
          },
        });
        out.purchases.push({ itemId: item.id, itemCode: item.code, quantity: line.quantity, balanceAfter: newBalance });
      }

      return out;
    });

    // P1-3: the vehicle record written by this entry, so fuel and repair can be
    // told apart in the audit log (old fuelVehicleNo/fuelLitres keys stay).
    const ve = result.vehicleExpense;
    const auditVehicleExpense = ve
      ? {
          kind: vehicleExpense?.kind ?? ve.type ?? null,
          vehicleNo: vehicle?.vehicleNo ?? null,
          odometerKm: vehicleExpense?.odometerKm ?? ve.odometerKm ?? null,
          litres: vehicleExpense?.kind === 'FUEL' && vehicleExpense.litres != null ? Number(vehicleExpense.litres) : null,
        }
      : null;

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SPEND_ENTRY_CREATED', module: 'ADMINISTRATION', recordId: result.pettyCash?.id ?? asset?.id ?? 'n/a',
      newValue: {
        amount: money, paidFrom, pettyCashCode: pcCode, assetCode: asset?.assetCode ?? null,
        costKind: amount > 0 && !stockLines.length ? costKind : null,
        maintenanceCode: mrcCode, stock: result.stock, purchases: result.purchases,
        fuelVehicleNo: vehicle?.vehicleNo ?? null, fuelLitres: vehicleExpense?.litres ?? null,
        vehicleExpense: auditVehicleExpense,
        description: data.description ?? null,
      },
    });

    return {
      pettyCash: result.pettyCash,
      assetCost: result.assetCost,
      maintenance: result.maintenance,
      stock: result.stock,
      purchases: result.purchases,
      vehicleExpense: result.vehicleExpense,
      total: money,
    };
  }
}
