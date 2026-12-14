import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../org/org.service';

/** One JSON object in system_settings holds every PR-form setting (design §5). */
export const PROCUREMENT_SETTINGS_KEY = 'procurement.ui';

export interface ProcurementUiSettings {
  /**
   * Req 1 — may the requester type the estimated unit prices? Default ON keeps
   * today's behaviour. OFF means Administration estimates every line, so the PR
   * goes to the pricing queue before it can enter approval.
   */
  requesterPricing: boolean;
  /** Req 3 — show the Purchase type picker on the PR form (default ON). */
  showPurchaseType: boolean;
  /** Req 3 — show the Budget code box on the PR form (default ON). */
  showBudgetCode: boolean;
  /**
   * Req 11 / P2-2 (ND-7) — how long a URGENT purchase request may sit at one
   * approval level before the next approvers and the requester are told.
   * Calendar hours. NORMAL requests have no clock.
   */
  urgentSlaHours: number;
  /**
   * P3-3 — GRN-created assets default their custodian to the PR requester.
   * Default OFF keeps today's behaviour (blank custodian, asset team fills
   * it on the Needs-details list). Turn on only when the business confirms
   * the requester is answerable for the item.
   */
  grnCustodianDefault: boolean;
}

export const DEFAULT_PROCUREMENT_SETTINGS: ProcurementUiSettings = {
  requesterPricing: true,
  showPurchaseType: true,
  showBudgetCode: true,
  urgentSlaHours: 72,
  grnCustodianDefault: false,
};

/** The range the API and the settings form accept. */
export const MIN_URGENT_SLA_HOURS = 1;
export const MAX_URGENT_SLA_HOURS = 720;

/**
 * One parser for every reader (settings API and the workflow SLA cron), so a
 * stored value can never mean two different things.
 */
export function parseProcurementSettings(value: string | null | undefined): ProcurementUiSettings {
  if (!value) return { ...DEFAULT_PROCUREMENT_SETTINGS };
  try {
    const stored = JSON.parse(value) as Partial<ProcurementUiSettings>;
    const hours = Number(stored.urgentSlaHours);
    return {
      // anything but an explicit false keeps the historic behaviour
      requesterPricing: stored.requesterPricing !== false,
      showPurchaseType: stored.showPurchaseType !== false,
      showBudgetCode: stored.showBudgetCode !== false,
      urgentSlaHours:
        Number.isFinite(hours) && hours >= MIN_URGENT_SLA_HOURS && hours <= MAX_URGENT_SLA_HOURS
          ? Math.round(hours)
          : DEFAULT_PROCUREMENT_SETTINGS.urgentSlaHours,
      // explicit true only — anything else keeps the historic blank custodian
      grnCustodianDefault: stored.grnCustodianDefault === true,
    };
  } catch {
    return { ...DEFAULT_PROCUREMENT_SETTINGS };
  }
}

@Injectable()
export class ProcurementSettingsService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  async get(): Promise<ProcurementUiSettings> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: PROCUREMENT_SETTINGS_KEY } });
    return parseProcurementSettings(row?.value);
  }

  async update(dto: Partial<ProcurementUiSettings>, actor: Actor): Promise<ProcurementUiSettings> {
    const before = await this.get();
    const pick = (value: boolean | undefined, current: boolean) =>
      typeof value === 'boolean' ? value : current;
    const hours = Number(dto.urgentSlaHours);
    const next: ProcurementUiSettings = {
      requesterPricing: pick(dto.requesterPricing, before.requesterPricing),
      showPurchaseType: pick(dto.showPurchaseType, before.showPurchaseType),
      showBudgetCode: pick(dto.showBudgetCode, before.showBudgetCode),
      urgentSlaHours:
        dto.urgentSlaHours !== undefined && Number.isFinite(hours)
          ? Math.min(MAX_URGENT_SLA_HOURS, Math.max(MIN_URGENT_SLA_HOURS, Math.round(hours)))
          : before.urgentSlaHours,
      grnCustodianDefault: pick(dto.grnCustodianDefault, before.grnCustodianDefault),
    };
    await this.prisma.systemSetting.upsert({
      where: { key: PROCUREMENT_SETTINGS_KEY },
      update: { value: JSON.stringify(next) },
      create: { key: PROCUREMENT_SETTINGS_KEY, value: JSON.stringify(next) },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'PROCUREMENT_SETTINGS_UPDATED', module: 'PROCUREMENT', recordId: PROCUREMENT_SETTINGS_KEY,
      oldValue: before, newValue: next,
    });
    return next;
  }
}
