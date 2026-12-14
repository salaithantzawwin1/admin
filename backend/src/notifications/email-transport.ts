import { Injectable, Logger } from '@nestjs/common';
import { EmailConfigService, type EmailConfig } from './email-config.service';

/** One email to hand to the SMTP transport. */
export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  from?: string;
}

/**
 * P3-4 — the actual SMTP send.
 *
 * nodemailer is loaded lazily (dynamic import) so the app boots and the
 * whole test suite runs even before the package is installed, and so a
 * missing package degrades to a clear, logged error instead of a crash.
 * The package is added to backend/package.json with this change; the
 * transport is only ever reached when an admin has enabled email with a
 * host saved in Settings, so a broken install can never break in-app
 * notifications — it can only fail (and retry) the queued email rows.
 */
@Injectable()
export class EmailTransportService {
  private readonly logger = new Logger(EmailTransportService.name);

  constructor(private emailConfig: EmailConfigService) {}

  async send(mail: OutgoingEmail, config?: EmailConfig): Promise<void> {
    const cfg = config ?? (await this.emailConfig.getRaw());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let nodemailer: any;
    try {
      // dynamic import: works whether nodemailer is installed or not
      nodemailer = await import('nodemailer');
    } catch {
      throw new Error('nodemailer is not installed — run npm install in backend/ (see P3-4)');
    }
    const createTransport = nodemailer.createTransport ?? nodemailer.default?.createTransport;
    if (!createTransport) throw new Error('nodemailer has no createTransport export');
    const transporter = createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.password } : undefined,
    });
    await transporter.sendMail({
      from: mail.from || cfg.from || cfg.user || 'no-reply@ams.local',
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
    });
  }

  /** Settings → "send test email" — proves host/credentials before saving on. */
  async sendTest(to: string): Promise<{ ok: boolean; message: string }> {
    const cfg = await this.emailConfig.getRaw();
    if (!cfg.host.trim()) {
      return { ok: false, message: 'Set the SMTP host first, then send the test.' };
    }
    try {
      await this.send(
        { to, subject: 'AMS test email', text: 'This is a test email from AMS notification settings (P3-4).' },
        cfg,
      );
      return { ok: true, message: `Test email sent to ${to}` };
    } catch (e) {
      this.logger.warn(`email test failed: ${(e as Error).message}`);
      return { ok: false, message: (e as Error).message };
    }
  }
}
