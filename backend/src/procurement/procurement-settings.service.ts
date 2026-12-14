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
}

export const DEFAULT_PROCUREMENT_SETTINGS: ProcurementUiSettings = {
  requesterPricing: true,
  showPurchaseType: true,
  showBudgetCode: true,
};

@Injectable()
export class ProcurementSettingsService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  async get(): Promise<ProcurementUiSettings> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: PROCUREMENT_SETTINGS_KEY } });
    if (!row?.value) return { ...DEFAULT_PROCUREMENT_SETTINGS };
    try {
      const stored = JSON.parse(row.value) as Partial<ProcurementUiSettings>;
      // anything but an explicit false keeps the historic behaviour
      return {
        requesterPricing: stored.requesterPricing !== false,
        showPurchaseType: stored.showPurchaseType !== false,
        showBudgetCode: stored.showBudgetCode !== false,
      };
    } catch {
      return { ...DEFAULT_PROCUREMENT_SETTINGS };
    }
  }

  /** Shorthand for the create/update path. */
  async requesterPricingEnabled(): Promise<boolean> {
    return (await this.get()).requesterPricing;
  }

  async update(dto: Partial<ProcurementUiSettings>, actor: Actor): Promise<ProcurementUiSettings> {
    const before = await this.get();
    const pick = (value: boolean | undefined, current: boolean) =>
      typeof value === 'boolean' ? value : current;
    const next: ProcurementUiSettings = {
      requesterPricing: pick(dto.requesterPricing, before.requesterPricing),
      showPurchaseType: pick(dto.showPurchaseType, before.showPurchaseType),
      showBudgetCode: pick(dto.showBudgetCode, before.showBudgetCode),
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
