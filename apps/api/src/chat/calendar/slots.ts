import type { BookingSlot, Locale } from "@lanafox/contracts";
import type {
  BusyInterval,
  CalendarRange,
  CalendarScheduleConfig,
} from "./types";

export const PRAGUE_TIMEZONE = "Europe/Prague" as const;

export const DEFAULT_SCHEDULE_CONFIG: CalendarScheduleConfig = {
  timezone: PRAGUE_TIMEZONE,
  workStartHour: 9,
  workEndHour: 18,
  defaultDurationMinutes: 90,
  bufferMinutes: 30,
  minLeadHours: 24,
  maxLookaheadDays: 14,
};

function parsePositiveInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

export function parseScheduleConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CalendarScheduleConfig {
  const workStartHour = parsePositiveInt(
    env.CALENDAR_WORK_START_HOUR,
    DEFAULT_SCHEDULE_CONFIG.workStartHour,
    6,
    20,
  );
  const workEndHour = parsePositiveInt(
    env.CALENDAR_WORK_END_HOUR,
    DEFAULT_SCHEDULE_CONFIG.workEndHour,
    workStartHour + 1,
    23,
  );
  return {
    timezone: PRAGUE_TIMEZONE,
    workStartHour,
    workEndHour,
    defaultDurationMinutes: parsePositiveInt(
      env.CALENDAR_SLOT_MINUTES,
      DEFAULT_SCHEDULE_CONFIG.defaultDurationMinutes,
      30,
      360,
    ),
    bufferMinutes: parsePositiveInt(
      env.CALENDAR_BUFFER_MINUTES,
      DEFAULT_SCHEDULE_CONFIG.bufferMinutes,
      0,
      120,
    ),
    minLeadHours: parsePositiveInt(
      env.CALENDAR_MIN_LEAD_HOURS,
      DEFAULT_SCHEDULE_CONFIG.minLeadHours,
      1,
      168,
    ),
    maxLookaheadDays: parsePositiveInt(
      env.CALENDAR_MAX_LOOKAHEAD_DAYS,
      DEFAULT_SCHEDULE_CONFIG.maxLookaheadDays,
      1,
      60,
    ),
  };
}

interface PragueParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const praguePartsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: PRAGUE_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function getPragueParts(utcMs: number): PragueParts {
  const parts = praguePartsFormatter.formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      map[part.type] = Number.parseInt(part.value, 10);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function getPragueOffsetMs(utcMs: number): number {
  const p = getPragueParts(utcMs);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

export function pragueLocalToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset1 = getPragueOffsetMs(naiveUtc);
  const candidate = naiveUtc - offset1;
  const offset2 = getPragueOffsetMs(candidate);
  return naiveUtc - offset2;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatPragueIsoWithOffset(utcMs: number): string {
  const p = getPragueParts(utcMs);
  const offsetMinutes = Math.round(getPragueOffsetMs(utcMs) / 60000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMinutes);
  const offH = pad2(Math.floor(absMin / 60));
  const offM = pad2(absMin % 60);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${sign}${offH}:${offM}`;
}

export function formatPragueGraphLocalDateTime(utcMs: number): string {
  const p = getPragueParts(utcMs);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

const LOCALE_TO_INTL: Record<Locale, string> = {
  en: "en-GB",
  uk: "uk-UA",
  cs: "cs-CZ",
};

const slotFormatters = new Map<
  Locale,
  { dateFmt: Intl.DateTimeFormat; timeFmt: Intl.DateTimeFormat }
>();

function getSlotFormatters(locale: Locale) {
  let cached = slotFormatters.get(locale);
  if (!cached) {
    const tag = LOCALE_TO_INTL[locale] ?? "en-GB";
    cached = {
      dateFmt: new Intl.DateTimeFormat(tag, {
        timeZone: PRAGUE_TIMEZONE,
        weekday: "short",
        day: "numeric",
        month: "short",
      }),
      timeFmt: new Intl.DateTimeFormat(tag, {
        timeZone: PRAGUE_TIMEZONE,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    };
    slotFormatters.set(locale, cached);
  }
  return cached;
}

export function formatSlotLabel(
  startMs: number,
  endMs: number,
  locale: Locale = "en",
): string {
  const { dateFmt, timeFmt } = getSlotFormatters(locale);
  return `${dateFmt.format(new Date(startMs))}, ${timeFmt.format(new Date(startMs))}–${timeFmt.format(new Date(endMs))} (${PRAGUE_TIMEZONE})`;
}

export function validateBookingWindow(
  startMs: number,
  endMs: number,
  config: CalendarScheduleConfig = DEFAULT_SCHEDULE_CONFIG,
  nowMs: number = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return { ok: false, reason: "invalid_interval" };
  }
  const durationMinutes = (endMs - startMs) / 60_000;
  if (durationMinutes < 30 || durationMinutes > 360) {
    return { ok: false, reason: "invalid_duration" };
  }
  const minLeadMs = nowMs + config.minLeadHours * 3_600_000;
  if (startMs < minLeadMs) {
    return { ok: false, reason: "lead_time_not_met" };
  }
  const maxStartMs = nowMs + (config.maxLookaheadDays + 1) * 86_400_000;
  if (startMs > maxStartMs) {
    return { ok: false, reason: "outside_lookahead_window" };
  }

  const startParts = getPragueParts(startMs);
  const workStartMs = pragueLocalToUtcMs(
    startParts.year,
    startParts.month,
    startParts.day,
    config.workStartHour,
    0,
  );
  const workEndMs = pragueLocalToUtcMs(
    startParts.year,
    startParts.month,
    startParts.day,
    config.workEndHour,
    0,
  );
  if (startMs < workStartMs || endMs > workEndMs) {
    return { ok: false, reason: "outside_working_hours" };
  }

  return { ok: true };
}

export function addPragueDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function parseDateOnlyOrIso(input: string, fallbackMs: number): {
  year: number;
  month: number;
  day: number;
} {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(input.trim());
  if (match) {
    return {
      year: Number.parseInt(match[1], 10),
      month: Number.parseInt(match[2], 10),
      day: Number.parseInt(match[3], 10),
    };
  }
  const parsedMs = Date.parse(input);
  const p = getPragueParts(Number.isNaN(parsedMs) ? fallbackMs : parsedMs);
  return { year: p.year, month: p.month, day: p.day };
}

export function intervalsOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function hasConflictWithBuffer(
  slotStartMs: number,
  slotEndMs: number,
  busyIntervals: readonly BusyInterval[],
  bufferMinutes: number,
): boolean {
  const bufferMs = bufferMinutes * 60_000;
  const paddedStart = slotStartMs - bufferMs;
  const paddedEnd = slotEndMs + bufferMs;
  return busyIntervals.some((busy) =>
    intervalsOverlap(paddedStart, paddedEnd, busy.startMs, busy.endMs),
  );
}

export function computeAvailableSlots(
  busyIntervals: readonly BusyInterval[],
  range: CalendarRange,
  config: CalendarScheduleConfig = DEFAULT_SCHEDULE_CONFIG,
  nowMs: number = Date.now(),
): BookingSlot[] {
  const durationMinutes =
    range.durationMinutes && range.durationMinutes >= 30 && range.durationMinutes <= 360
      ? range.durationMinutes
      : config.defaultDurationMinutes;
  const stepMinutes = durationMinutes + config.bufferMinutes;
  const durationMs = durationMinutes * 60_000;
  const earliestAllowedStart = nowMs + config.minLeadHours * 3_600_000;

  const startDay = parseDateOnlyOrIso(range.startDateIso, nowMs);
  const requestedEndDay = parseDateOnlyOrIso(
    range.endDateIso,
    nowMs + config.maxLookaheadDays * 86_400_000,
  );

  const startDayNum = Date.UTC(startDay.year, startDay.month - 1, startDay.day);
  const endDayNum = Date.UTC(
    requestedEndDay.year,
    requestedEndDay.month - 1,
    requestedEndDay.day,
  );
  const daySpan = Math.min(
    config.maxLookaheadDays,
    Math.max(0, Math.floor((endDayNum - startDayNum) / 86_400_000)),
  );

  const slots: BookingSlot[] = [];
  const locale = range.locale ?? "en";

  for (let offset = 0; offset <= daySpan; offset++) {
    const day = addPragueDays(startDay.year, startDay.month, startDay.day, offset);
    const workEndMs = pragueLocalToUtcMs(
      day.year,
      day.month,
      day.day,
      config.workEndHour,
      0,
    );

    let cursorMinutes = config.workStartHour * 60;
    while (true) {
      const startHour = Math.floor(cursorMinutes / 60);
      const startMinute = cursorMinutes % 60;
      const slotStartMs = pragueLocalToUtcMs(
        day.year,
        day.month,
        day.day,
        startHour,
        startMinute,
      );
      const slotEndMs = slotStartMs + durationMs;
      if (slotEndMs > workEndMs) break;

      if (
        slotStartMs >= earliestAllowedStart &&
        !hasConflictWithBuffer(
          slotStartMs,
          slotEndMs,
          busyIntervals,
          config.bufferMinutes,
        )
      ) {
        slots.push({
          startIso: formatPragueIsoWithOffset(slotStartMs),
          endIso: formatPragueIsoWithOffset(slotEndMs),
          timezone: PRAGUE_TIMEZONE,
          label: formatSlotLabel(slotStartMs, slotEndMs, locale),
        });
      }

      cursorMinutes += stepMinutes;
      if (slots.length >= 40) return slots;
    }
  }

  return slots;
}
