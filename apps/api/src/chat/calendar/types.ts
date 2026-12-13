import type { BookingRequest, BookingSlot, Locale } from "@lanafox/contracts";

export interface CalendarRange {
  startDateIso: string;
  endDateIso: string;
  durationMinutes?: number;
  locale?: Locale;
}

export interface BusyInterval {
  startMs: number;
  endMs: number;
}

export interface CalendarBookingResult {
  status: "created_tentative" | "conflict" | "unavailable";
  eventId?: string;
  slot?: BookingSlot;
  reason?: string;
}

export interface StoredBooking {
  bookingId: string;
  eventId: string;
  showAs: "tentative";
  booking: BookingRequest;
  createdAtIso: string;
}

export interface CalendarScheduleConfig {
  timezone: "Europe/Prague";
  workStartHour: number;
  workEndHour: number;
  defaultDurationMinutes: number;
  bufferMinutes: number;
  minLeadHours: number;
  maxLookaheadDays: number;
}

export interface CalendarProvider {
  getAvailableSlots(range: CalendarRange): Promise<BookingSlot[]>;
  createBooking(booking: BookingRequest): Promise<CalendarBookingResult>;
  pingToken?(): Promise<void>;
}
