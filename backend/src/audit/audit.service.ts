import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { auditContext } from './request-context';

export interface AuditEntry {
  userId?: string;
  username?: string;
  action: string;
  module: string;
  recordId?: string;
  oldValue?: unknown;
  newValue?: unknown;
  ipAddress?: string;
  userAgent?: string;
  severity?: 'INFO' | 'WARNING' | 'CRITICAL';
}

@Injectable()
export class AuditService {
  private logger = new Logger('Audit');

  constructor(private prisma: PrismaService) {}

  /** Append-only: creates an audit record. Never updates or deletes.
   *  Pass `{ rethrow: true }` when the caller runs inside a transaction: a
   *  failed audit write then rolls the transaction back instead of leaving an
   *  unaudited change behind. */
  async log(entry: AuditEntry, client?: any, opts?: { rethrow?: boolean }) {
    try {
      // Entries written from services have no request object; the context
      // middleware carries the caller's address so the trail is complete.
      const meta = auditContext.getStore();
      const db: any = client ?? this.prisma;
      await db.auditLog.create({
        data: {
          userId: entry.userId,
          username: entry.username,
          action: entry.action,
          module: entry.module,
          recordId: entry.recordId,
          oldValue: entry.oldValue === undefined ? undefined : (entry.oldValue as object),
          newValue: entry.newValue === undefined ? undefined : (entry.newValue as object),
          ipAddress: entry.ipAddress ?? meta?.ip,
          userAgent: entry.userAgent ?? meta?.userAgent,
          severity: entry.severity || 'INFO',
        },
      });
    } catch (e) {
      // audit must never break the main flow, but must be visible in logs
      this.logger.error(`Failed to write audit log: ${e}`);
      if (opts?.rethrow) throw e;
    }
  }
}
