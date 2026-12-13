import {
  bookingRequestSchema,
  type BookingRequest,
  type BookingSlot,
} from "@lanafox/contracts";
import {
  addPragueDays,
  computeAvailableSlots,
  DEFAULT_SCHEDULE_CONFIG,
  formatPragueIsoWithOffset,
  formatSlotLabel,
  getPragueParts,
  hasConflictWithBuffer,
  PRAGUE_TIMEZONE,
  pragueLocalToUtcMs,
  validateBookingWindow,
} from "./slots";
import type {
  BusyInterval,
  CalendarBookingResult,
  CalendarProvider,
  CalendarRange,
  CalendarScheduleConfig,
  StoredBooking,
} from "./types";

function createSeededPragueBusyIntervals(nowMs: number): BusyInterval[] {
  const today = getPragueParts(nowMs);
  const d1 = addPragueDays(today.year, today.month, today.day, 1);
  const d2 = addPragueDays(today.year, today.month, today.day, 2);
  const d3 = addPragueDays(today.year, today.month, today.day, 3);

  return [
    {
      startMs: pragueLocalToUtcMs(d1.year, d1.month, d1.day, 11, 0),
      endMs: pragueLocalToUtcMs(d1.year, d1.month, d1.day, 13, 0),
    },
    {
      startMs: pragueLocalToUtcMs(d2.year, d2.month, d2.day, 14, 0),
      endMs: pragueLocalToUtcMs(d2.year, d2.month, d2.day, 17, 0),
    },
    {
      startMs: pragueLocalToUtcMs(d3.year, d3.month, d3.day, 9, 0),
      endMs: pragueLocalToUtcMs(d3.year, d3.month, d3.day, 11, 0),
    },
  ];
}

export class MockCalendarProvider implements CalendarProvider {
  readonly bookings: StoredBooking[] = [];
  private readonly bookingsById = new Map<string, StoredBooking>();
  private readonly busy: BusyInterval[];
  private readonly config: CalendarScheduleConfig;
  private readonly now: () => number;
  private eventCounter = 1;

  constructor(options?: {
    config?: CalendarScheduleConfig;
    now?: () => number;
    initialBusy?: BusyInterval[];
  }) {
    this.config = options?.config ?? DEFAULT_SCHEDULE_CONFIG;
    this.now = options?.now ?? Date.now;
    this.busy = options?.initialBusy
      ? [...options.initialBusy]
      : createSeededPragueBusyIntervals(this.now());
  }

  async getAvailableSlots(range: CalendarRange): Promise<BookingSlot[]> {
    return computeAvailableSlots(this.busy, range, this.config, this.now());
  }

  async createBooking(rawBooking: BookingRequest): Promise<CalendarBookingResult> {
    const parsed = bookingRequestSchema.safeParse(rawBooking);
    if (!parsed.success) {
      return { status: "unavailable", reason: "invalid_booking" };
    }
    const booking = parsed.data;

    const existing = this.bookingsById.get(booking.bookingId);
    if (existing) {
      return {
        status: "created_tentative",
        eventId: existing.eventId,
        slot: {
          startIso: existing.booking.slotStartIso,
          endIso: existing.booking.slotEndIso,
          timezone: PRAGUE_TIMEZONE,
          label: formatSlotLabel(
            Date.parse(existing.booking.slotStartIso),
            Date.parse(existing.booking.slotEndIso),
            existing.booking.locale,
          ),
        },
      };
    }

    const startMs = Date.parse(booking.slotStartIso);
    const endMs = Date.parse(booking.slotEndIso);
    const windowCheck = validateBookingWindow(
      startMs,
      endMs,
      this.config,
      this.now(),
    );
    if (!windowCheck.ok) {
      return {
        status:
          windowCheck.reason === "invalid_interval"
            ? "unavailable"
            : "conflict",
        reason: windowCheck.reason,
      };
    }

    // Re-verify slot availability immediately before creating the tentative event
    if (
      hasConflictWithBuffer(startMs, endMs, this.busy, this.config.bufferMinutes)
    ) {
      return { status: "conflict", reason: "slot_unavailable" };
    }

    const eventId = `mock-cal-${this.eventCounter++}`;
    const stored: StoredBooking = {
      bookingId: booking.bookingId,
      eventId,
      showAs: "tentative",
      booking,
      createdAtIso: new Date(this.now()).toISOString(),
    };

    this.bookingsById.set(booking.bookingId, stored);
    this.bookings.push(stored);
    if (this.bookings.length > 100) {
      this.bookings.shift();
    }
    this.busy.push({ startMs, endMs });

    return {
      status: "created_tentative",
      eventId,
      slot: {
        startIso: formatPragueIsoWithOffset(startMs),
        endIso: formatPragueIsoWithOffset(endMs),
        timezone: PRAGUE_TIMEZONE,
        label: formatSlotLabel(startMs, endMs, booking.locale),
      },
    };
  }
}
