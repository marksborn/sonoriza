import assert from "node:assert/strict";
import test from "node:test";

import { prisma } from "@/lib/prisma";
import {
  getFirstRunGate,
  type ConfigurationAssessment,
} from "@/services/configuration-readiness";

import { generatePlaylists } from "./generate-playlists";
import { scheduleStatus } from "./schedule-retry-policy";

const integrationTest = process.env.DATABASE_URL ? test : test.skip;
const SECRET_TOKEN = "spotify-test-token-never-log";

type RunSummary = {
  inconclusive: boolean;
  inconclusiveReason?: string;
  qualityPassed: boolean;
  qualityFailures: unknown[];
  incrementalCollection: {
    podcastCandidatesRead: number;
  };
  sourceCollection: {
    configuredSourceCount: number;
    attemptedSourceCount: number;
    unavailableSourceCount: number;
    readSourceCount: number;
    confirmedSourceCount: number;
    notAttemptedSourceCount: number;
    planningRounds: number;
    failures: Array<{
      source: string;
      errorKind: string;
      status: number | null;
      operation: string | null;
      retryAfterSeconds: number | null;
    }>;
    sources: Array<{
      source: string;
      state: "CONFIRMED" | "UNAVAILABLE" | "NOT_ATTEMPTED";
      pagesRead: number;
      partialRead: boolean;
    }>;
  };
  spotifyApi: {
    rateLimitedCount: number;
    retries: number;
    retryWaitMs: number;
    totalCalls: number;
    sourceReads: Record<string, { pagesRead: number }>;
  };
  targets: unknown[];
};

function jsonResponse(body: unknown, init: ResponseInit = { status: 200 }): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

function episode(uri: string, programId: string, durationMs = 300_000) {
  return {
    item: {
      uri,
      name: uri,
      duration_ms: durationMs,
      type: "episode",
      is_local: false,
      is_playable: true,
      show: { id: programId, name: programId },
      resume_point: { fully_played: false, resume_position_ms: 0 },
    },
  };
}

async function createFixture(input: { sources?: number; targets?: number } = {}) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const user = await prisma.user.create({
    data: { email: `spotify-orchestration-${suffix}@example.test` },
  });

  await prisma.account.create({
    data: {
      userId: user.id,
      type: "oauth",
      provider: "spotify",
      providerAccountId: `spotify-${suffix}`,
      access_token: SECRET_TOKEN,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      scope: "user-library-read user-read-playback-position",
    },
  });

  for (let index = 0; index < (input.sources ?? 1); index += 1) {
    await prisma.sourcePlaylist.create({
      data: {
        userId: user.id,
        kind: "PODCAST",
        spotifyType: "PLAYLIST",
        spotifyId: `playlist-source-${index}-${suffix}`,
        name: `Podcast source ${index + 1}`,
      },
    });
  }

  for (let index = 0; index < (input.targets ?? 1); index += 1) {
    await prisma.targetPlaylist.create({
      data: {
        userId: user.id,
        name: `Target ${index + 1}`,
        spotifyPlaylistId: `playlist-target-${index}-${suffix}`,
        priority: index,
        durationMode: "FIXED",
        fixedDurationSeconds: 300,
        podcastPercent: 100,
        sequencePattern: ["PODCAST"],
        maxEpisodesPerProgram: 10,
      },
    });
  }

  return user;
}

async function readRun(runId: string) {
  return prisma.generationRun.findUniqueOrThrow({
    where: { id: runId },
    select: {
      status: true,
      error: true,
      summary: true,
      logs: {
        orderBy: { createdAt: "asc" },
        select: { level: true, message: true, data: true },
      },
    },
  });
}

function summaryObject(summary: unknown): RunSummary {
  assert.ok(summary && typeof summary === "object" && !Array.isArray(summary));
  return summary as unknown as RunSummary;
}

integrationTest(
  "recovered Retry-After continues the simulation and persists auditable wait metrics",
  { concurrency: false },
  async (t) => {
    const user = await createFixture();
    t.after(async () => {
      // This case deliberately replaces setTimeout with an immediate callback,
      // so wall-clock time does not actually advance by the mocked 2 seconds.
      // Clear only this test's persisted provider backoff before later cases;
      // production uses the real timer, by which point the same window expires.
      await prisma.$executeRawUnsafe('DELETE FROM "ProviderBackoff" WHERE "provider" = \'spotify\'');
      await prisma.user.delete({ where: { id: user.id } });
    });

    const originalFetch = globalThis.fetch;
    const originalRandom = Math.random;
    const originalSetTimeout = globalThis.setTimeout;
    let calls = 0;
    const waits: number[] = [];

    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(
          { error: { status: 429, message: "Too many requests" } },
          { status: 429, headers: { "Retry-After": "2" } },
        );
      }
      return jsonResponse({
        items: [episode("spotify:episode:recovered", "show-recovered")],
        next: null,
      });
    }) as typeof fetch;
    Math.random = () => 0;
    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      waits.push(Number(delay ?? 0));
      callback(...args);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;

    try {
      const result = await generatePlaylists({
        userId: user.id,
        trigger: "SIMULATION",
        simulate: true,
      });
      assert.equal(result.status, "SUCCESS");
      assert.equal(calls, 2);
      assert.deepEqual(waits, [2000]);

      const run = await readRun(result.runId);
      const summary = summaryObject(run.summary);
      assert.equal(summary.inconclusive, false);
      assert.equal(summary.qualityPassed, true);
      assert.equal(summary.spotifyApi.rateLimitedCount, 1);
      assert.equal(summary.spotifyApi.retries, 1);
      assert.equal(summary.spotifyApi.retryWaitMs, 2000);
      assert.equal(summary.spotifyApi.totalCalls, 2);
    } finally {
      globalThis.fetch = originalFetch;
      Math.random = originalRandom;
      globalThis.setTimeout = originalSetTimeout;
    }
  },
);

integrationTest(
  "newest inconclusive simulation classifies confirmed, unavailable and not-attempted sources without using a partial pool",
  { concurrency: false },
  async (t) => {
    const user = await createFixture({ sources: 3 });
    t.after(async () => {
      await prisma.user.delete({ where: { id: user.id } });
    });

    await prisma.generationRun.create({
      data: {
        userId: user.id,
        trigger: "SIMULATION",
        simulation: true,
        status: "SUCCESS",
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 59_000),
        summary: {
          configurationFingerprint: "fingerprint-test",
          qualityPassed: true,
          inconclusive: false,
        },
      },
    });

    const originalFetch = globalThis.fetch;
    const originalRandom = Math.random;
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          items: [episode("spotify:episode:known-partial", "show-partial")],
          next: null,
        });
      }
      return jsonResponse(
        {
          error: {
            status: 429,
            message: `Authorization: Bearer ${SECRET_TOKEN}`,
          },
        },
        { status: 429, headers: { "Retry-After": "0" } },
      );
    }) as typeof fetch;
    Math.random = () => 0;

    try {
      const result = await generatePlaylists({
        userId: user.id,
        trigger: "SIMULATION",
        simulate: true,
      });
      assert.equal(result.status, "FAILED");
      assert.equal(calls, 3);

      const run = await readRun(result.runId);
      const summary = summaryObject(run.summary);
      assert.equal(summary.inconclusive, true);
      assert.equal(summary.inconclusiveReason, "RATE_LIMITED");
      assert.equal(summary.qualityPassed, false);
      assert.deepEqual(summary.qualityFailures, []);
      assert.equal(summary.incrementalCollection.podcastCandidatesRead, 1);
      assert.equal(summary.sourceCollection.configuredSourceCount, 3);
      assert.equal(summary.sourceCollection.attemptedSourceCount, 2);
      assert.equal(summary.sourceCollection.readSourceCount, 1);
      assert.equal(summary.sourceCollection.confirmedSourceCount, 1);
      assert.equal(summary.sourceCollection.unavailableSourceCount, 1);
      assert.equal(summary.sourceCollection.notAttemptedSourceCount, 1);
      assert.deepEqual(
        summary.sourceCollection.sources.map((source) => source.state).sort(),
        ["CONFIRMED", "NOT_ATTEMPTED", "UNAVAILABLE"],
      );
      assert.equal(summary.sourceCollection.failures.length, 1);
      assert.equal(summary.sourceCollection.failures[0]?.errorKind, "RATE_LIMITED");
      assert.equal(summary.sourceCollection.failures[0]?.status, 429);
      assert.equal(summary.sourceCollection.failures[0]?.operation, "playlist-items");
      assert.equal(summary.spotifyApi.rateLimitedCount, 2);
      assert.equal(summary.spotifyApi.retries, 1);
      assert.equal(summary.spotifyApi.totalCalls, 3);

      const sourceCollectionSerialized = JSON.stringify(summary.sourceCollection);
      assert.doesNotMatch(sourceCollectionSerialized, /playlist-source-/i);

      const serialized = JSON.stringify({
        summary: run.summary,
        logs: run.logs,
        error: run.error,
      });
      assert.doesNotMatch(serialized, new RegExp(SECRET_TOKEN, "i"));
      assert.doesNotMatch(serialized, /Authorization|Bearer/i);

      const assessment = {
        issues: [],
        fingerprint: "fingerprint-test",
      } as unknown as ConfigurationAssessment;
      const gate = await getFirstRunGate(user.id, assessment);
      assert.equal(gate.realRunAllowed, true);
      assert.equal(gate.requiresSimulation, true);
      assert.equal(gate.reason, null);
    } finally {
      globalThis.fetch = originalFetch;
      Math.random = originalRandom;
    }
  },
);

integrationTest(
  "real generation with an incomplete required read performs zero Spotify writes",
  { concurrency: false },
  async (t) => {
    const user = await createFixture({ sources: 2 });
    t.after(async () => {
      await prisma.user.delete({ where: { id: user.id } });
    });

    const originalFetch = globalThis.fetch;
    const originalRandom = Math.random;
    let calls = 0;
    let writes = 0;

    globalThis.fetch = (async (_input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        writes += 1;
        return jsonResponse({ unexpected: true }, { status: 500 });
      }

      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          items: [episode("spotify:episode:real-partial", "show-real-partial")],
          next: null,
        });
      }
      return jsonResponse(
        { error: { status: 429, message: "Too many requests" } },
        { status: 429, headers: { "Retry-After": "0" } },
      );
    }) as typeof fetch;
    Math.random = () => 0;

    try {
      const result = await generatePlaylists({
        userId: user.id,
        trigger: "MANUAL",
        simulate: false,
      });
      assert.equal(result.status, "FAILED");
      assert.equal(writes, 0);

      const run = await readRun(result.runId);
      const summary = summaryObject(run.summary);
      assert.equal(summary.inconclusive, true);
      assert.equal(summary.qualityPassed, false);
      assert.deepEqual(summary.qualityFailures, []);
      assert.match(run.error ?? "", /bloqueada antes de alterar o Spotify/i);
    } finally {
      globalThis.fetch = originalFetch;
      Math.random = originalRandom;
    }
  },
);

integrationTest(
  "one source shared by two destinations is collected once for the run",
  { concurrency: false },
  async (t) => {
    const user = await createFixture({ targets: 2 });
    t.after(async () => {
      await prisma.user.delete({ where: { id: user.id } });
    });

    const originalFetch = globalThis.fetch;
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({
        items: [
          episode("spotify:episode:target-one", "show-one"),
          episode("spotify:episode:target-two", "show-two"),
        ],
        next: null,
      });
    }) as typeof fetch;

    try {
      const result = await generatePlaylists({
        userId: user.id,
        trigger: "SIMULATION",
        simulate: true,
      });
      assert.equal(result.status, "SUCCESS");
      // 1 shared source page + 1 authoritative state read per planned episode
      // (completion replan, metered separately from source collection).
      assert.equal(calls, 3);

      const run = await readRun(result.runId);
      const summary = summaryObject(run.summary);
      assert.equal(summary.qualityPassed, true);
      assert.equal(summary.sourceCollection.readSourceCount, 1);
      assert.equal(summary.sourceCollection.confirmedSourceCount, 1);
      assert.equal(summary.sourceCollection.notAttemptedSourceCount, 0);
      assert.equal(summary.sourceCollection.planningRounds, 1);
      assert.equal(summary.targets.length, 2);
      assert.equal(summary.spotifyApi.totalCalls, 1);
      const completionReplan = (summary as unknown as Record<string, unknown>).podcastCompletionReplan as {
        checks: number;
        replans: number;
        spotifyApi: { totalCalls: number };
      };
      assert.equal(completionReplan.checks, 1);
      assert.equal(completionReplan.replans, 0);
      assert.equal(completionReplan.spotifyApi.totalCalls, 2);
      const sourceMetrics = Object.values(summary.spotifyApi.sourceReads);
      assert.equal(sourceMetrics.length, 1);
      assert.equal(sourceMetrics[0]?.pagesRead, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  },
);

// Planner/unit tests continue below unchanged in this file.

integrationTest(
  "#435 Gate 3H a hung Spotify write times out as ambiguous and keeps the slot retryable",
  { concurrency: false },
  async (t) => {
    const user = await createFixture();
    t.after(async () => {
      await prisma.user.delete({ where: { id: user.id } });
    });

    const originalFetch = globalThis.fetch;
    const originalTimeout = process.env.SPOTIFY_WRITE_TIMEOUT_MS;
    process.env.SPOTIFY_WRITE_TIMEOUT_MS = "50";
    const keepAlive = setInterval(() => {}, 1_000);
    t.after(() => clearInterval(keepAlive));
    let writes = 0;

    globalThis.fetch = (async (_input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        writes += 1;
        const signal = init?.signal;
        assert.ok(signal, "Spotify writes must carry a deadline signal");
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(signal.reason ?? new Error("aborted")),
            { once: true },
          );
        });
      }
      return jsonResponse({
        snapshot_id: "snapshot-before",
        items: [episode("spotify:episode:hung-write", "show-hung-write")],
        next: null,
      });
    }) as typeof fetch;

    try {
      const result = await generatePlaylists({
        userId: user.id,
        trigger: "MANUAL",
        simulate: false,
      });

      assert.equal(writes, 1, "the ambiguous write must not be retried in-process");
      assert.notEqual(result.status, "SUCCESS");

      const run = await readRun(result.runId);
      const summary = summaryObject(run.summary) as unknown as {
        targets: Array<Record<string, unknown>>;
      };
      const target = summary.targets[0];
      assert.equal(target?.ambiguousWriteTimeout, true);
      assert.equal(target?.writeOutcome, "UNKNOWN_TIMEOUT");
      assert.match(String(target?.error ?? ""), /write outcome is unknown/);

      assert.equal(scheduleStatus(result.status, target ?? null, run.summary), "FAILED");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalTimeout === undefined) delete process.env.SPOTIFY_WRITE_TIMEOUT_MS;
      else process.env.SPOTIFY_WRITE_TIMEOUT_MS = originalTimeout;
    }
  },
);

// CALENDAR-05 (#553). Kept in this file on purpose: the Spotify backoff row is
// global, so these cases must not run in parallel with the 429 cases above.
const CALENDAR_ID = "private-calendar@example.test";

type CalendarReply = "SAME" | "CANCELLED" | "MOVED" | "UNAVAILABLE";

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
      if (reply === "UNAVAILABLE") return jsonResponse({ error: "down" }, { status: 503 });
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
