/** §13: daily ferry auto-release cutoff (Asia/Yangon wall clock). */
export const DEFAULT_AUTO_RELEASE_TIME = '05:00';
export const AUTO_RELEASE_TIME_KEY = 'car.ferry_auto_release_time';

/** Parse an HH:mm string; null when invalid. */
export function parseAutoReleaseTime(value: unknown): string | null {
  const s = typeof value === 'string' ? value.trim() : '';
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  return m ? s : null;
}

/** Active cutoff time from system_settings, default 05:00. */
export async function autoReleaseTimeSetting(db: any): Promise<string> {
  try {
    const row = await db?.systemSetting?.findUnique?.({ where: { key: AUTO_RELEASE_TIME_KEY } });
    const raw = row?.value == null ? null : (() => { try { return JSON.parse(row.value); } catch { return row.value; } })();
    return parseAutoReleaseTime(raw) ?? DEFAULT_AUTO_RELEASE_TIME;
  } catch {
    return DEFAULT_AUTO_RELEASE_TIME;
  }
}
