import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  ConfidentialClientApplication,
  type ICachePlugin,
  type TokenCacheContext,
} from "@azure/msal-node";
import {
  bookingRequestSchema,
  type BookingRequest,
  type BookingSlot,
} from "@lanafox/contracts";
import { escapeHtml, type TableClientLike } from "../../azure";
import type { Store } from "../../contact";
import {
  computeAvailableSlots,
  DEFAULT_SCHEDULE_CONFIG,
  formatPragueGraphLocalDateTime,
  formatPragueIsoWithOffset,
  formatSlotLabel,
  hasConflictWithBuffer,
  PRAGUE_TIMEZONE,
  validateBookingWindow,
} from "./slots";
import type {
  BusyInterval,
  CalendarBookingResult,
  CalendarProvider,
  CalendarRange,
  CalendarScheduleConfig,
} from "./types";

const GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";
const GRAPH_SCOPES = ["https://graph.microsoft.com/Calendars.ReadWrite", "offline_access"];
const GRAPH_FETCH_TIMEOUT_MS = 10_000;
const MAX_CALENDAR_VIEW_PAGES = 5;
const OAUTH_PARTITION_KEY = "oauth";
const OAUTH_ROW_KEY = "ms-calendar";
const OAUTH_AAD = `${OAUTH_PARTITION_KEY}:${OAUTH_ROW_KEY}`;
const PING_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const SLOT_LOCK_PENDING_TTL_MS = 2 * 60 * 1000;
const SLOT_BUCKET_MS = 15 * 60 * 1000;

function sanitizeSingleLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
}

function deriveAesKey(secret: string): Buffer {
  if (secret.length < 32) {
    throw new Error(
      "CHAT_TOKEN_ENCRYPTION_KEY must be at least 32 characters long",
    );
  }
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encryptTokenPayload(
  plaintext: string,
  secret: string,
  aad?: string,
): string {
  const key = deriveAesKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${tag.toString("base64")}.${encrypted.toString("base64")}`;
}

export function decryptTokenPayload(
  ciphertext: string,
  secret: string,
  aad?: string,
): string {
  const parts = ciphertext.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted token payload");
  }
  const key = deriveAesKey(secret);
  const iv = Buffer.from(parts[0], "base64");
  const tag = Buffer.from(parts[1], "base64");
  const encrypted = Buffer.from(parts[2], "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) {
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    "utf8",
  );
}

function getStatusCode(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "statusCode" in error) {
    const code = (error as { statusCode?: unknown }).statusCode;
    if (typeof code === "number") return code;
  }
  return undefined;
}

export interface OAuthTokenRecord {
  serializedCache: string;
  lastPingAtMs: number;
  updatedAtIso: string;
}

export class EncryptedTableTokenStore {
  private readonly client: TableClientLike;
  private readonly encryptionKey: string;

  constructor(client: TableClientLike, encryptionKey: string) {
    deriveAesKey(encryptionKey);
    this.client = client;
    this.encryptionKey = encryptionKey;
  }

  async load(): Promise<OAuthTokenRecord | null> {
    try {
      const entity = await this.client.getEntity(
        OAUTH_PARTITION_KEY,
        OAUTH_ROW_KEY,
      );
      const encrypted =
        typeof entity.hash === "string" && entity.hash.length > 0
          ? entity.hash
          : "";
      if (!encrypted) return null;
      let serializedCache: string;
      try {
        serializedCache = decryptTokenPayload(
          encrypted,
          this.encryptionKey,
          OAUTH_AAD,
        );
      } catch {
        // Backwards compatibility for pre-AAD encrypted rows
        serializedCache = decryptTokenPayload(encrypted, this.encryptionKey);
      }
      return {
        serializedCache,
        lastPingAtMs: Number(entity.count ?? 0),
        updatedAtIso:
          typeof entity.etag === "string" ? entity.etag : new Date().toISOString(),
      };
    } catch (error) {
      if (getStatusCode(error) === 404) {
        return null;
      }
      throw error;
    }
  }

  async save(serializedCache: string, lastPingAtMs: number): Promise<void> {
    const encrypted = encryptTokenPayload(
      serializedCache,
      this.encryptionKey,
      OAUTH_AAD,
    );

    for (let attempt = 0; attempt < 5; attempt++) {
      let existingEtag: string | undefined;
      let existingPing = 0;
      try {
        const existing = await this.client.getEntity(
          OAUTH_PARTITION_KEY,
          OAUTH_ROW_KEY,
        );
        existingEtag =
          typeof existing.etag === "string" ? existing.etag : undefined;
        existingPing = Number(existing.count ?? 0);
      } catch (getError) {
        if (getStatusCode(getError) !== 404) {
          throw getError;
        }
      }

      const entity = {
        partitionKey: OAUTH_PARTITION_KEY,
        rowKey: OAUTH_ROW_KEY,
        // Deliberately omit `expires` so hourly TTL cleanup never deletes OAuth state
        hash: encrypted,
        count: Math.floor(Math.max(existingPing, lastPingAtMs)),
      };

      if (!existingEtag) {
        try {
          await this.client.createEntity(entity);
          return;
        } catch (createError) {
          if (getStatusCode(createError) === 409) {
            continue;
          }
          throw createError;
        }
      }

      try {
        await this.client.updateEntity(entity, "Replace", {
          etag: existingEtag,
        });
        return;
      } catch (updateError) {
        if (getStatusCode(updateError) === 412) {
          continue;
        }
        throw updateError;
      }
    }

    throw new Error("OAuth token cache optimistic concurrency retries exhausted");
  }

  createMsalCachePlugin(now = Date.now): ICachePlugin {
    return {
      beforeCacheAccess: async (context: TokenCacheContext) => {
        const record = await this.load();
        if (record?.serializedCache) {
          context.tokenCache.deserialize(record.serializedCache);
        }
      },
      afterCacheAccess: async (context: TokenCacheContext) => {
        if (context.cacheHasChanged) {
          const existing = await this.load();
          await this.save(
            context.tokenCache.serialize(),
            existing?.lastPingAtMs || now(),
          );
        }
      },
    };
  }
}

export interface AccessTokenProvider {
  getAccessToken(forceRefresh?: boolean): Promise<string>;
  getLastPingAtMs?(): Promise<number>;
  markPinged?(nowMs: number): Promise<void>;
}

export class MsalGraphTokenProvider implements AccessTokenProvider {
  private readonly cca: ConfidentialClientApplication;
  private readonly tokenStore: EncryptedTableTokenStore;
  private readonly fallbackRefreshToken?: string;
  private readonly now: () => number;

  constructor(options: {
    clientId: string;
    clientSecret: string;
    authority?: string;
    tokenStore: EncryptedTableTokenStore;
    fallbackRefreshToken?: string;
    now?: () => number;
  }) {
    this.tokenStore = options.tokenStore;
    this.fallbackRefreshToken = options.fallbackRefreshToken;
    this.now = options.now ?? Date.now;
    this.cca = new ConfidentialClientApplication({
      auth: {
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        authority:
          options.authority || "https://login.microsoftonline.com/consumers",
      },
      cache: {
        cachePlugin: this.tokenStore.createMsalCachePlugin(this.now),
      },
    });
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const cache = this.cca.getTokenCache();
    const accounts = await cache.getAllAccounts();
    if (accounts.length > 0) {
      const result = await this.cca.acquireTokenSilent({
        account: accounts[0],
        scopes: GRAPH_SCOPES,
        forceRefresh,
      });
      if (result?.accessToken) {
        return result.accessToken;
      }
    }

    if (this.fallbackRefreshToken) {
      const result = await this.cca.acquireTokenByRefreshToken({
        refreshToken: this.fallbackRefreshToken,
        scopes: GRAPH_SCOPES,
        forceCache: true,
      });
      if (result?.accessToken) {
        return result.accessToken;
      }
    }

    throw new Error(
      "Microsoft Calendar OAuth session is not initialized. Run the OAuth bootstrap script first.",
    );
  }

  async getLastPingAtMs(): Promise<number> {
    const record = await this.tokenStore.load();
    return record?.lastPingAtMs ?? 0;
  }

  async markPinged(nowMs: number): Promise<void> {
    const record = await this.tokenStore.load();
    if (record) {
      await this.tokenStore.save(record.serializedCache, nowMs);
    }
  }
}

interface GraphCalendarViewEvent {
  id?: string;
  isCancelled?: boolean;
  showAs?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
}

interface GraphCalendarViewResponse {
  value?: GraphCalendarViewEvent[];
  "@odata.nextLink"?: string;
}

function parseGraphDateTimeMs(dateTime?: string): number {
  if (!dateTime) return Number.NaN;
  const trimmed = dateTime.trim();
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed);
  return Date.parse(hasZone ? trimmed : `${trimmed}Z`);
}

export class MicrosoftGraphCalendarProvider implements CalendarProvider {
  private readonly tokenProvider: AccessTokenProvider;
  private readonly store: Store;
  private readonly config: CalendarScheduleConfig;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(options: {
    tokenProvider: AccessTokenProvider;
    store: Store;
    config?: CalendarScheduleConfig;
    fetchFn?: typeof fetch;
    now?: () => number;
  }) {
    this.tokenProvider = options.tokenProvider;
    this.store = options.store;
    this.config = options.config ?? DEFAULT_SCHEDULE_CONFIG;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private async fetchBusyIntervals(
    startIsoUtc: string,
    endIsoUtc: string,
  ): Promise<BusyInterval[]> {
    const token = await this.tokenProvider.getAccessToken(false);
    const params = new URLSearchParams({
      startDateTime: startIsoUtc,
      endDateTime: endIsoUtc,
      $select: "start,end,showAs,isCancelled",
      $top: "100",
    });

    const busy: BusyInterval[] = [];
    let nextUrl: string | undefined =
      `${GRAPH_BASE_URL}/me/calendarView?${params.toString()}`;

    for (let page = 0; page < MAX_CALENDAR_VIEW_PAGES && nextUrl; page++) {
      if (!nextUrl.startsWith("https://graph.microsoft.com/")) {
        throw new Error("Unexpected Microsoft Graph pagination host");
      }

      const response = await this.fetchFn(nextUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          Prefer: 'outlook.timezone="UTC"',
        },
        signal: AbortSignal.timeout(GRAPH_FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(`Microsoft Graph calendarView failed (${response.status})`);
      }

      const payload = (await response.json()) as GraphCalendarViewResponse;
      for (const item of payload.value ?? []) {
        if (item.isCancelled) continue;
        if (item.showAs === "free") continue;
        const startMs = parseGraphDateTimeMs(item.start?.dateTime);
        const endMs = parseGraphDateTimeMs(item.end?.dateTime);
        if (
          Number.isFinite(startMs) &&
          Number.isFinite(endMs) &&
          endMs > startMs
        ) {
          busy.push({ startMs, endMs });
        }
      }

      nextUrl =
        typeof payload["@odata.nextLink"] === "string" &&
        payload["@odata.nextLink"].length > 0
          ? payload["@odata.nextLink"]
          : undefined;
    }

    return busy;
  }

  async getAvailableSlots(range: CalendarRange): Promise<BookingSlot[]> {
    const nowMs = this.now();
    const startMs = Number.isFinite(Date.parse(range.startDateIso))
      ? Date.parse(range.startDateIso) - 86_400_000
      : nowMs;
    const rawEndMs = Number.isFinite(Date.parse(range.endDateIso))
      ? Date.parse(range.endDateIso) + 2 * 86_400_000
      : nowMs + (this.config.maxLookaheadDays + 2) * 86_400_000;
    const cappedEndMs = Math.min(
      rawEndMs,
      startMs + (this.config.maxLookaheadDays + 3) * 86_400_000,
    );

    const busy = await this.fetchBusyIntervals(
      new Date(startMs).toISOString(),
      new Date(cappedEndMs).toISOString(),
    );
    return computeAvailableSlots(busy, range, this.config, nowMs);
  }

  async createBooking(rawBooking: BookingRequest): Promise<CalendarBookingResult> {
    const parsed = bookingRequestSchema.safeParse(rawBooking);
    if (!parsed.success) {
      return { status: "unavailable", reason: "invalid_booking" };
    }
    const booking = parsed.data;
    const startMs = Date.parse(booking.slotStartIso);
    const endMs = Date.parse(booking.slotEndIso);
    const nowMs = this.now();
    const windowCheck = validateBookingWindow(
      startMs,
      endMs,
      this.config,
      nowMs,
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

    const bookingClaimKey = `booking-${booking.bookingId}`;
    const slotHash = createHash("sha256")
      .update(`${booking.slotStartIso}|${booking.slotEndIso}|${booking.clientEmail}`)
      .digest("hex");

    const existingBookingClaim = await this.store.claim(
      bookingClaimKey,
      {
        hash: slotHash,
        state: "pending",
        expires: nowMs + CLAIM_TTL_MS,
      },
      nowMs,
    );

    if (existingBookingClaim) {
      if (existingBookingClaim.hash !== slotHash) {
        return { status: "conflict", reason: "idempotency_conflict" };
      }
      if (existingBookingClaim.state === "accepted") {
        return {
          status: "created_tentative",
          eventId: booking.bookingId,
          slot: {
            startIso: formatPragueIsoWithOffset(startMs),
            endIso: formatPragueIsoWithOffset(endMs),
            timezone: PRAGUE_TIMEZONE,
            label: formatSlotLabel(startMs, endMs, booking.locale),
          },
        };
      }
      if (existingBookingClaim.state === "pending") {
        return { status: "conflict", reason: "booking_in_progress" };
      }
    }

    // Multi-bucket distributed lock prevents concurrent overlapping double-bookings across [start - buffer, end + buffer]
    const bufferMs = this.config.bufferMinutes * 60_000;
    const firstBucket = Math.floor((startMs - bufferMs) / SLOT_BUCKET_MS);
    const lastBucket = Math.floor((endMs + bufferMs - 1) / SLOT_BUCKET_MS);
    const slotLockKeys: string[] = [];
    for (let bucket = firstBucket; bucket <= lastBucket; bucket++) {
      const slotLockKey = `slotlock-${bucket}`;
      const existingSlotLock = await this.store.claim(
        slotLockKey,
        {
          hash: booking.bookingId,
          state: "pending",
          expires: nowMs + SLOT_LOCK_PENDING_TTL_MS,
        },
        nowMs,
      );
      if (existingSlotLock && existingSlotLock.hash !== booking.bookingId) {
        await this.store.finish(bookingClaimKey, "limited");
        return { status: "conflict", reason: "slot_locked" };
      }
      slotLockKeys.push(slotLockKey);
    }

    try {
      // Immediately re-verify live Microsoft Calendar availability before creating event
      const windowStartIso = new Date(
        startMs - (this.config.bufferMinutes + 60) * 60_000,
      ).toISOString();
      const windowEndIso = new Date(
        endMs + (this.config.bufferMinutes + 60) * 60_000,
      ).toISOString();
      const liveBusy = await this.fetchBusyIntervals(windowStartIso, windowEndIso);

      if (
        hasConflictWithBuffer(
          startMs,
          endMs,
          liveBusy,
          this.config.bufferMinutes,
        )
      ) {
        await this.store.finish(bookingClaimKey, "limited");
        return { status: "conflict", reason: "slot_unavailable" };
      }

      const token = await this.tokenProvider.getAccessToken(false);
      const htmlBody = [
        "<p><strong>Tentative photoshoot request (via lanafox.eu AI assistant)</strong></p>",
        `<p><strong>Client:</strong> ${escapeHtml(booking.clientName)} (${escapeHtml(booking.clientEmail)})</p>`,
        `<p><strong>Shoot type:</strong> ${escapeHtml(booking.shootType)}</p>`,
        `<p><strong>Location:</strong> ${escapeHtml(booking.location)}</p>`,
        `<p><strong>Locale:</strong> ${escapeHtml(booking.locale)}</p>`,
        booking.notes
          ? `<p><strong>Notes:</strong> ${escapeHtml(booking.notes)}</p>`
          : "",
        "<p><em>Status: Tentative — awaiting direct confirmation &amp; deposit per FAQ policy.</em></p>",
      ].join("");

      const safeShootType = sanitizeSingleLine(booking.shootType);
      const safeClientName = sanitizeSingleLine(booking.clientName);
      const safeLocation = sanitizeSingleLine(booking.location);

      const response = await this.fetchFn(`${GRAPH_BASE_URL}/me/events`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(GRAPH_FETCH_TIMEOUT_MS),
        body: JSON.stringify({
          subject: `[Tentative] ${safeShootType} — ${safeClientName}`,
          showAs: "tentative",
          transactionId: booking.bookingId,
          start: {
            dateTime: formatPragueGraphLocalDateTime(startMs),
            timeZone: PRAGUE_TIMEZONE,
          },
          end: {
            dateTime: formatPragueGraphLocalDateTime(endMs),
            timeZone: PRAGUE_TIMEZONE,
          },
          location: {
            displayName: safeLocation,
          },
          body: {
            contentType: "HTML",
            content: htmlBody,
          },
        }),
      });

      if (!response.ok) {
        await this.store.finish(bookingClaimKey, "uncertain");
        return { status: "unavailable", reason: `graph_http_${response.status}` };
      }

      const created = (await response.json()) as { id?: string };
      await this.store.finish(bookingClaimKey, "accepted");
      await Promise.all(
        slotLockKeys.map((key) => this.store.finish(key, "accepted")),
      );

      return {
        status: "created_tentative",
        eventId: created.id || booking.bookingId,
        slot: {
          startIso: formatPragueIsoWithOffset(startMs),
          endIso: formatPragueIsoWithOffset(endMs),
          timezone: PRAGUE_TIMEZONE,
          label: formatSlotLabel(startMs, endMs, booking.locale),
        },
      };
    } catch {
      await this.store.finish(bookingClaimKey, "uncertain");
      return { status: "unavailable", reason: "graph_error" };
    }
  }

  async pingToken(): Promise<void> {
    const nowMs = this.now();
    if (this.tokenProvider.getLastPingAtMs) {
      const lastPing = await this.tokenProvider.getLastPingAtMs();
      if (lastPing > 0 && nowMs - lastPing < PING_INTERVAL_MS) {
        return;
      }
    }
    await this.tokenProvider.getAccessToken(true);
    if (this.tokenProvider.markPinged) {
      await this.tokenProvider.markPinged(nowMs);
    }
  }
}
