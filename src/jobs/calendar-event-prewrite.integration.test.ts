import assert from "node:assert/strict";
import test from "node:test";

import { prisma } from "@/lib/prisma";

import { generatePlaylists } from "./generate-playlists";
import { scheduleStatus } from "./schedule-retry-policy";

const integrationTest = process.env.DATABASE_URL ? test : test.skip;
const CALENDAR_ID = "private-calendar@example.test";

type CalendarReply = "SAME" | "CANCELLED" | "MOVED" | "UNAVAILABLE";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Runs one per-event generation whose calendar changes after the first read. */
async function runEventGeneration(
  t: { after: (fn: () => Promise<void>) => void },
  secondRead: CalendarReply,
) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const user = await prisma.user.create({
    data: { email: `calendar-prewrite-${suffix}@example.test` },
  });
  t.after(async () => {
    await prisma.user.delete({ where: { id: user.id } });
  });
  for (const provider of ["spotify", "google"]) {
    await prisma.account.create({
      data: {
        userId: user.id,
        type: "oauth",
        provider,
        providerAccountId: `${provider}-${suffix}`,
        access_token: "test-token",
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        scope: "user-library-read user-read-playback-position",
      },
    });
  }
  await prisma.calendarSelection.create({
    data: { userId: user.id, googleCalendarId: CALENDAR_ID, usedForDuration: true },
  });
  await prisma.sourcePlaylist.create({
    data: {
      userId: user.id,
      kind: "PODCAST",
      spotifyType: "PLAYLIST",
      spotifyId: `source-${suffix}`,
      name: "Podcast source",
    },
  });
  const target = await prisma.targetPlaylist.create({
    data: {
      userId: user.id,
      name: "Carro",
      spotifyPlaylistId: `target-${suffix}`,
      durationMode: "CALENDAR",
      calendarDurationStrategy: "PER_EVENT",
      emptyCalendarBehavior: "CLEAR",
      updatePolicy: "REBUILD_DAILY",
      podcastPercent: 100,
      sequencePattern: ["PODCAST"],
      maxEpisodesPerProgram: 10,
    },
  });

  const start = new Date();
  start.setHours(12, 0, 0, 0);
  const end = new Date(start.getTime() + 15 * 60_000);
  const event = (offsetMs: number) => ({
    id: "event-a",
    status: "confirmed",
    start: { dateTime: new Date(start.getTime() + offsetMs).toISOString() },
    end: { dateTime: new Date(end.getTime() + offsetMs).toISOString() },
  });

  let calendarReads = 0;
  let writes = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).hostname === "www.googleapis.com") {
      calendarReads += 1;
      const reply = calendarReads === 1 ? "SAME" : secondRead;
      if (reply === "UNAVAILABLE") return jsonResponse({ error: "down" }, 503);
      if (reply === "CANCELLED") return jsonResponse({ items: [] });
      return jsonResponse({ items: [event(reply === "MOVED" ? 30 * 60_000 : 0)] });
    }
    if ((init?.method ?? "GET").toUpperCase() !== "GET") {
      writes += 1;
      return jsonResponse({ snapshot_id: "snapshot-after" });
    }
    return jsonResponse({
      snapshot_id: "snapshot-before",
      items: [1, 2, 3].map((index) => ({
        item: {
          uri: `spotify:episode:event-${index}`,
          id: `event-${index}`,
          name: `Episode ${index}`,
          duration_ms: 300_000,
          type: "episode",
          is_local: false,
          is_playable: true,
          show: { id: `show-${index}`, name: `Show ${index}` },
          resume_point: { fully_played: false, resume_position_ms: 0 },
        },
      })),
      next: null,
    });
  }) as typeof fetch;

  try {
    const result = await generatePlaylists({
      userId: user.id,
      trigger: "SCHEDULED",
      targetPlaylistIds: [target.id],
      date: start,
      eventScopeByTargetId: {
        [target.id]: {
          eventId: "event-a",
          startsAt: start.toISOString(),
          endsAt: end.toISOString(),
        },
      },
      scheduledPolicyByTargetId: { [target.id]: "REBUILD_DAILY" },
      rebuildByTargetId: {
        [target.id]: { snapshotBefore: "snapshot-before", currentCount: 3, currentDurationMs: 900_000 },
      },
    });
    const run = await prisma.generationRun.findUniqueOrThrow({
      where: { id: result.runId },
      include: { logs: true, items: true },
    });
    const summary = run.summary as Record<string, unknown>;
    return {
      run,
      summary,
      calendarReads,
      writes,
      check: summary.calendarEventPrewrite as { status: string; spotifyWrites: boolean } | undefined,
      slotStatus: scheduleStatus(result.status, null, run.summary),
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

integrationTest("#553 an unchanged event is confirmed and published", { concurrency: false }, async (t) => {
  const outcome = await runEventGeneration(t, "SAME");
  assert.equal(outcome.run.status, "SUCCESS", outcome.run.error ?? "");
  assert.equal(outcome.check?.status, "PASSED");
  assert.equal(outcome.calendarReads, 2);
  assert.ok(outcome.writes > 0);
  assert.ok(outcome.run.items.length > 0);
});

for (const change of ["CANCELLED", "MOVED"] as const) {
  integrationTest(`#553 an event ${change} during planning is never published`, { concurrency: false }, async (t) => {
    const outcome = await runEventGeneration(t, change);
    assert.equal(outcome.check?.status, "BLOCKED_EVENT_CHANGED", outcome.run.error ?? "");
    assert.equal(outcome.check?.spotifyWrites, false);
    assert.equal(outcome.writes, 0, "the current playlist is kept, even with CLEAR");
    assert.equal(outcome.run.items.length, 0);
    assert.match(outcome.run.error ?? "", /cancelado ou alterado durante a geração/);
    assert.equal(outcome.slotStatus, "BLOCKED");
  });
}

integrationTest("#553 an unreadable calendar blocks the write and stays retryable", { concurrency: false }, async (t) => {
  const outcome = await runEventGeneration(t, "UNAVAILABLE");
  assert.equal(outcome.check?.status, "BLOCKED_CALENDAR_UNAVAILABLE", outcome.run.error ?? "");
  assert.equal(outcome.writes, 0);
  assert.equal(outcome.slotStatus, "FAILED");
  const evidence = JSON.stringify([outcome.run.error, outcome.summary.calendarEventPrewrite, outcome.run.logs.at(-1)]);
  assert.doesNotMatch(evidence, /private-calendar/);
});
