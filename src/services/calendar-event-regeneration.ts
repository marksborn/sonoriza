import { createHash } from "node:crypto";

import { prisma } from "@/lib/prisma";
import { computeCalendarDuration } from "@/services/google-calendar";
import type { CalendarDurationBlock, CalendarDurationResult } from "@/services/google-calendar";
import { resolveTargetCalendarScope } from "@/services/target-calendar-selection";

/**
 * CALENDAR-05 (#553): the calendar replaces the daily schedule as the automatic
 * trigger of a target. This changes WHEN a target is generated and WHICH single
 * event it covers; composition stays with the existing engine.
 *
 * Opt-in per target (Sequência por evento) plus the operator switch
 * CALENDAR_05_EVENT_REGENERATION_MODE=ACTIVE. With the switch off the saved
 * daily schedule keeps running, so it is also the rollback.
 *
 * Reuses TargetScheduleRun with one scheduleKey per event fingerprint, which
 * inherits claim idempotency, retries and restart takeover.
 */

export const EVENT_REGENERATION_SCHEDULE_MARKER = ":event:";

/**
 * Quota guard: every event is a full Spotify generation, so very short events
 * do not get one. They are skipped by the decision and the playlist is kept.
 */
export const EVENT_REGENERATION_MIN_EVENT_MS = 10 * 60_000;

export function eventQualifiesForRegeneration(
  block: Pick<CalendarDurationBlock, "durationMs">,
): boolean {
  return block.durationMs >= EVENT_REGENERATION_MIN_EVENT_MS;
}

export function eventRegenerationEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env.CALENDAR_05_EVENT_REGENERATION_MODE?.trim() === "ACTIVE";
}

export type EventScope = Readonly<{
  eventId: string;
  startsAt: string;
  endsAt: string;
}>;

/** Same event unchanged = same key, however often the calendar is polled. */
export function eventRegenerationScheduleKey(
  targetPlaylistId: string,
  timeZone: string,
  event: Pick<CalendarDurationBlock, "eventId" | "startsAt" | "endsAt">,
): string {
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        targetPlaylistId,
        event.eventId,
        event.startsAt.toISOString(),
        event.endsAt.toISOString(),
        timeZone,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
  return `${targetPlaylistId}${EVENT_REGENERATION_SCHEDULE_MARKER}${fingerprint}`;
}

/** What a slot was generated for; the event id is stored only as a hash. */
export type EventSlotRecord = Readonly<{ ref: string; startsAt: string; endsAt: string }>;

export function eventSlotRecord(targetPlaylistId: string, scope: EventScope): EventSlotRecord {
  return {
    ref: createHash("sha256")
      .update(JSON.stringify([targetPlaylistId, scope.eventId]))
      .digest("hex")
      .slice(0, 32),
    startsAt: scope.startsAt,
    endsAt: scope.endsAt,
  };
}

/** Reads the record back from TargetScheduleRun.details; null when absent. */
export function readEventSlotRecord(details: unknown): EventSlotRecord | null {
  const record = (details as { calendarEvent?: Partial<EventSlotRecord> } | null)?.calendarEvent;
  if (
    typeof record?.ref !== "string" ||
    typeof record.startsAt !== "string" ||
    typeof record.endsAt !== "string"
  ) {
    return null;
  }
  return { ref: record.ref, startsAt: record.startsAt, endsAt: record.endsAt };
}

export const EVENT_SMALL_SHIFT_MS = 15 * 60_000;
/** Beyond this, a started event is no longer taken as the same use of the playlist. */
export const EVENT_STARTED_SHIFT_LIMIT_MS = 2 * 60 * 60_000;

/**
 * True when the target's latest publication was made for this same event and only
 * its time changed: by up to 15 minutes at both ends, or by up to 2 hours once
 * the event has started, when replacing the playlist would interrupt its use.
 * Always compared with the published time, so small shifts do not add up.
 */
export function publishedEventStillServes(input: {
  published: EventSlotRecord | null;
  targetPlaylistId: string;
  event: Pick<CalendarDurationBlock, "eventId" | "startsAt" | "endsAt">;
  now: Date;
}): boolean {
  const { published, event } = input;
  if (!published) return false;
  const current = eventSlotRecord(input.targetPlaylistId, {
    eventId: event.eventId,
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt.toISOString(),
  });
  if (current.ref !== published.ref) return false;
  const startShift = Math.abs(event.startsAt.getTime() - Date.parse(published.startsAt));
  const endShift = Math.abs(event.endsAt.getTime() - Date.parse(published.endsAt));
  if (startShift <= EVENT_SMALL_SHIFT_MS && endShift <= EVENT_SMALL_SHIFT_MS) return true;
  return event.startsAt <= input.now && startShift <= EVENT_STARTED_SHIFT_LIMIT_MS;
}

export type EventRegenerationDecision =
  | Readonly<{ action: "GENERATE"; event: CalendarDurationBlock; scheduleKey: string; reason: "LEAD_TIME_REACHED" | "INSIDE_LEAD_TIME_OR_STARTED" }>
  | Readonly<{ action: "WAIT_LEAD_TIME"; event: CalendarDurationBlock; generateAt: Date }>
  | Readonly<{ action: "WAIT_CURRENT_EVENT"; event: CalendarDurationBlock }>
  | Readonly<{ action: "NO_EVENT" }>;

/**
 * Deterministic: events in global chronology, one at a time. An event whose
 * run already published holds the playlist until it ends, so a following event
 * never replaces content that is in use. An event that ended without publishing
 * holds nothing and gives way to the next one. No event means no action: the
 * current playlist is kept.
 */
export function decideEventRegeneration(input: {
  blocks: readonly CalendarDurationBlock[];
  now: Date;
  leadMinutes: number;
  targetPlaylistId: string;
  timeZone: string;
  finishedScheduleKeys: ReadonlySet<string>;
  /** Slots that will not run again and never published their event. */
  unpublishedScheduleKeys?: ReadonlySet<string>;
}): EventRegenerationDecision {
  const nowMs = input.now.getTime();
  const leadMs = input.leadMinutes * 60_000;
  const ordered = input.blocks
    .filter((block) => eventQualifiesForRegeneration(block) && block.endsAt.getTime() > nowMs)
    .filter(
      (block) =>
        !input.unpublishedScheduleKeys?.has(
          eventRegenerationScheduleKey(input.targetPlaylistId, input.timeZone, block),
        ),
    )
    .sort(
      (a, b) =>
        a.startsAt.getTime() - b.startsAt.getTime() ||
        a.endsAt.getTime() - b.endsAt.getTime() ||
        a.key.localeCompare(b.key),
    );
  const event = ordered[0];
  if (!event) return { action: "NO_EVENT" };

  const scheduleKey = eventRegenerationScheduleKey(
    input.targetPlaylistId,
    input.timeZone,
    event,
  );
  if (input.finishedScheduleKeys.has(scheduleKey)) {
    return { action: "WAIT_CURRENT_EVENT", event };
  }

  const generateAtMs = event.startsAt.getTime() - leadMs;
  if (nowMs < generateAtMs) {
    return { action: "WAIT_LEAD_TIME", event, generateAt: new Date(generateAtMs) };
  }
  return {
    action: "GENERATE",
    event,
    scheduleKey,
    // A tick lands up to 5 minutes after the exact lead time.
    reason:
      nowMs - generateAtMs <= 5 * 60_000 ? "LEAD_TIME_REACHED" : "INSIDE_LEAD_TIME_OR_STARTED",
  };
}

/** Narrows a day's calendar to one event; empty when it no longer exists unchanged. */
export function narrowCalendarToEvent(
  calendar: CalendarDurationResult,
  scope: EventScope,
): CalendarDurationResult {
  const block = calendar.blocks.find(
    (entry) =>
      entry.eventId === scope.eventId &&
      entry.startsAt.toISOString() === scope.startsAt &&
      entry.endsAt.toISOString() === scope.endsAt,
  );
  return {
    ...calendar,
    durationMs: block?.durationMs ?? 0,
    maxEventDurationMs: block?.durationMs ?? 0,
    matchedEvents: block ? 1 : 0,
    blocks: block ? [block] : [],
  };
}

export type EventPrewriteCheck = Readonly<{
  status: "PASSED" | "BLOCKED_EVENT_CHANGED" | "BLOCKED_CALENDAR_UNAVAILABLE";
  targetIds: readonly string[];
}>;

/**
 * Last check before a per-event publication: re-reads the calendar and requires
 * the planned event to still exist unchanged (id, start, end, filter). A failed
 * read is never taken as "unchanged". Provider errors are not returned because
 * their text carries calendar identifiers.
 */
export async function checkEventScopesBeforeWrite(
  scopes: ReadonlyArray<Readonly<{ targetId: string; scope: EventScope }>>,
  readCalendar: (targetId: string) => Promise<CalendarDurationResult>,
): Promise<EventPrewriteCheck> {
  const changed: string[] = [];
  for (const { targetId, scope } of scopes) {
    let calendar: CalendarDurationResult;
    try {
      calendar = await readCalendar(targetId);
    } catch {
      return { status: "BLOCKED_CALENDAR_UNAVAILABLE", targetIds: [targetId] };
    }
    if (narrowCalendarToEvent(calendar, scope).matchedEvents === 0) changed.push(targetId);
  }
  return changed.length > 0
    ? { status: "BLOCKED_EVENT_CHANGED", targetIds: changed }
    : { status: "PASSED", targetIds: scopes.map((entry) => entry.targetId) };
}

export type EventRegenerationTarget = Readonly<{
  id: string;
  calendarMode: "LEGACY_GLOBAL" | "SELECTED" | "ALL_QUERYABLE";
  calendarEventFilterMode: "ALL" | "MARKER";
  calendarEventMarker: string | null;
}>;

/** Today's events plus tomorrow's when the lead time crosses midnight. */
export async function loadEventRegenerationBlocks(
  userId: string,
  target: EventRegenerationTarget,
  now: Date,
  leadMinutes: number,
): Promise<CalendarDurationBlock[]> {
  const [queryable, linked] = await Promise.all([
    prisma.calendarSelection.findMany({
      where: { userId, selected: true },
      select: { googleCalendarId: true, usedForDuration: true },
    }),
    prisma.targetPlaylistCalendar.findMany({
      where: { targetPlaylistId: target.id },
      select: {
        calendarSelection: { select: { googleCalendarId: true, selected: true, userId: true } },
      },
    }),
  ]);
  const scope = resolveTargetCalendarScope({
    mode: target.calendarMode,
    selectedGoogleCalendarIds: linked
      .filter((row) => row.calendarSelection.userId === userId && row.calendarSelection.selected)
      .map((row) => row.calendarSelection.googleCalendarId),
    queryableCalendarIds: queryable.map((row) => row.googleCalendarId),
    legacyDurationCalendarIds: queryable
      .filter((row) => row.usedForDuration)
      .map((row) => row.googleCalendarId),
  });
  const filter = { mode: target.calendarEventFilterMode, marker: target.calendarEventMarker };
  const today = await computeCalendarDuration(userId, scope.calendarIds, now, filter);
  const horizon = new Date(now.getTime() + leadMinutes * 60_000);
  if (horizon.toDateString() === now.toDateString()) return today.blocks;
  const tomorrow = await computeCalendarDuration(userId, scope.calendarIds, horizon, filter);
  return [...today.blocks, ...tomorrow.blocks];
}
