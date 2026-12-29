import { DEFAULT_DRIVER_TEMPLATES, DriverTemplates } from '../settings/driver-templates';

  export function dayTimeSlotsStatic(ymd: string, nowMs: number): { hhmm: string; timeText: string; data: string }[] {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    if (!m) return [];
    const p2 = (n: number) => String(n).padStart(2, '0');
    const y = Number(m[1]); const mo = Number(m[2]); const da = Number(m[3]);
    const nowY = new Date(nowMs + 6.5 * 3600 * 1000);
    const todayYmd = `${nowY.getUTCFullYear()}-${p2(nowY.getUTCMonth() + 1)}-${p2(nowY.getUTCDate())}`;
    // base: today = now floored to 15 min, later days = 08:00
    const baseMin = ymd === todayYmd ? Math.floor((nowY.getUTCHours() * 60 + nowY.getUTCMinutes()) / 15) * 15 : 8 * 60;
    const capMin = 15 * 60 + 30; // last button 15:30
    const mins: number[] = [baseMin + 15, baseMin + 30, baseMin + 45];
    // hourly buttons sit on clock hours (:00), the first one after the +45 slot —
    // base 11:45 → 12:00, 12:15, 12:30 then 13:00, 14:00 … (never 12:45)
    const firstHour = Math.floor((baseMin + 45) / 60) + 1;
    for (let h = firstHour; h * 60 <= capMin; h++) mins.push(h * 60);
    mins.push(capMin); // always end at 15:30
    const out: { hhmm: string; timeText: string; data: string }[] = [];
    const seen = new Set<number>();
    for (const minsOfDay of mins.sort((x, z) => x - z)) {
      if (seen.has(minsOfDay)) continue;
      seen.add(minsOfDay);
      if (minsOfDay < baseMin || minsOfDay > capMin) continue;
      const hh = Math.floor(minsOfDay / 60); const mm = minsOfDay % 60;
      const isoMs = Date.UTC(y, mo - 1, da, hh, mm) - 6.5 * 3600 * 1000;
      if (isoMs < nowMs) continue; // past time hidden
      const ampm = hh >= 12 ? 'PM' : 'AM';
      const h12 = hh % 12 === 0 ? 12 : hh % 12;
      const hhmm = `${p2(hh)}:${p2(mm)}`;
      out.push({ hhmm, timeText: `${h12}:${p2(mm)} ${ampm}`, data: `${ymd}|${hhmm}` });
    }
    return out;
  }

  /** End-time buttons for a chosen Start on the same Day: 30-min steps after
   *  Start up to the 17:30 office close. Past times are hidden. */
  export function dayEndTimeSlotsStatic(ymd: string, startHhmm: string, nowMs: number): { hhmm: string; timeText: string; data: string }[] {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    const sm = /^(\d{1,2}):(\d{2})$/.exec(String(startHhmm ?? '').trim());
    if (!m || !sm) return [];
    const p2 = (n: number) => String(n).padStart(2, '0');
    const y = Number(m[1]); const mo = Number(m[2]); const da = Number(m[3]);
    const startMin = Number(sm[1]) * 60 + Number(sm[2]);
    if (!Number.isFinite(startMin)) return [];
    const capMin = 17 * 60 + 30; // office close
    const out: { hhmm: string; timeText: string; data: string }[] = [];
    for (let minsOfDay = startMin + 30; minsOfDay <= capMin; minsOfDay += 30) {
      const hh = Math.floor(minsOfDay / 60); const mm = minsOfDay % 60;
      const isoMs = Date.UTC(y, mo - 1, da, hh, mm) - 6.5 * 3600 * 1000;
      if (isoMs <= nowMs) continue;
      const ampm = hh >= 12 ? 'PM' : 'AM';
      const h12 = hh % 12 === 0 ? 12 : hh % 12;
      const hhmm = `${p2(hh)}:${p2(mm)}`;
      out.push({ hhmm, timeText: `${h12}:${p2(mm)} ${ampm}`, data: `${ymd}|${hhmm}` });
    }
    return out;
  }

  /** Return-trip auto ETA: Start + 2h, capped at the 17:30 office close and
   *  snapped DOWN to the 30-min grid the END buttons show (Start+30, +60 …).
   *  Null when no grid slot fits (Start ≥ 17:00). */
  export function returnAutoEndHhmmStatic(startHhmm: string): string | null {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(startHhmm ?? '').trim());
    if (!m) return null;
    const startMin = Number(m[1]) * 60 + Number(m[2]);
    const capMin = 17 * 60 + 30;
    const capped = Math.min(startMin + 120, capMin);
    const steps = Math.floor((capped - startMin) / 30);
    if (steps < 1) return null;
    const endMin = startMin + steps * 30;
    const p2 = (n: number) => String(n).padStart(2, '0');
    return `${p2(Math.floor(endMin / 60))}:${p2(endMin % 60)}`;
  }

  export function weekDaysStatic(nowMs: number, tpl: DriverTemplates = DEFAULT_DRIVER_TEMPLATES): { ymd: string; short: string; text: string }[] {
    const p2 = (n: number) => String(n).padStart(2, '0');
    const wk = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const today = new Date(nowMs + 6.5 * 3600 * 1000);
    const out: { ymd: string; short: string; text: string }[] = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
      const short = `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
      const ymd = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
      const head = i === 0 ? tpl.dayToday : i === 1 ? tpl.dayTomorrow : wk[d.getUTCDay()];
      out.push({ ymd, short, text: `${head} ${short}` });
    }
    return out;
  }

  export function parseTimeShorthandStatic(line: string): { time: string; pax?: number; pickup?: string } | null {
    const m = line.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\/(.*))?$/i);
    if (!m) return null;
    const [, hRaw, mRaw, half, rest] = m;
    if (!mRaw && !half) return null; // needs minutes or am/pm — a lone "3" is not a time
    let h = Number(hRaw);
    const mi = mRaw ? Number(mRaw) : 0;
    if (half?.toLowerCase() === 'pm' && h < 12) h += 12;
    if (half?.toLowerCase() === 'am' && h === 12) h = 0;
    if (h > 23 || mi > 59) return null;
    const p2 = (n: number) => String(n).padStart(2, '0');
    let pax: number | undefined;
    let pickup: string | undefined;
    if (rest != null) {
      const segs = rest.split('/').map((s) => s.trim()).filter((s) => s !== '');
      if (segs[0] && /^\d{1,2}$/.test(segs[0])) {
        pax = Number(segs[0]);
        if (pax < 1 || pax > 60) return null;
        pickup = segs.slice(1).join(' / ') || undefined;
      } else {
        pickup = segs.join(' / ') || undefined; // "1:30 PM / Fortune Office" — no pax given
      }
    }
    return { time: `${p2(h)}:${p2(mi)}`, ...(pax != null ? { pax } : {}), ...(pickup ? { pickup } : {}) };
  }

  export function parseCarDateStatic(raw: string): string | null {
    const t = raw.trim();
    // full form: 2026-09-28 08:30 / 2026-09-28 0830 / 2026-09-28T08:30
    const m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):?(\d{2})?$/);
    if (m) {
      const [, y, mo, d, h, mi] = m;
      const hour = Number(h);
      const minute = Number(mi ?? '0');
      if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
      // a clock typo must be REPORTED (the card shows "(မမှန်ပါ)"), never clamped:
      // "2026-12-20 25:00" silently became 23:00 and filed a wrong trip.
      // (A bad minute needs no guard — "09:75" is simply not a valid instant.)
      if (hour > 23) return null;
      const dt = new Date(`${y}-${mo}-${d}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+06:30`);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    // short form: D/M[/YY or YYYY] [HH[:]MM] — day-first (Myanmar usage),
    // 09:00 default when the time is omitted; year <100 → 2000+
    const s = t.match(/^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?(?:\s+(\d{1,2})[:.]?(\d{2})?)?$/);
    if (s) {
      const [, dRaw, moRaw, yRaw, hRaw, miRaw] = s;
      let day = Number(dRaw);
      let month = Number(moRaw);
      // month-first speakers (9/29 = Sep 29) hit an impossible 29th month —
      // when only one side can be a month, read the other as the day
      if (month > 12 && day <= 12) {
        [day, month] = [month, day];
      }
      if (month < 1 || month > 12 || day < 1 || day > 31) return null;
      let year = yRaw ? Number(yRaw) : new Date().getFullYear();
      if (year < 100) year += 2000;
      const hour = hRaw != null ? Number(hRaw) : 9;
      const minute = miRaw != null ? Number(miRaw) : 0;
      if (hour > 23) return null; // "5/10 25:30" is a typo, not 23:30
      const dt = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+06:30`);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    return null;
  }

