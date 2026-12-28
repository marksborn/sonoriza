import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { runScheduledGeneration } from "@/jobs/scheduled-generation";
import { prisma } from "@/lib/prisma";
import { assessCalendar03GenerationConfiguration } from "@/services/calendar-event-composition-generation";
import { eventRegenerationScheduleKey } from "@/services/calendar-event-regeneration";
import { assessConfiguration } from "@/services/configuration-readiness";
import { getActiveSpotifyBackoff } from "@/services/spotify/backoff";

/**
 * CALENDAR-05 (#553) Gate 3: real scheduler ticks against PostgreSQL, with only
 * Google and Spotify HTTP faked. Lives outside src/jobs and runs in its own CI
 * step because a tick is global: it walks every user and reads the single
 * Spotify backoff row, so it must not share the database with other files.
 */
const integrationTest = process.env.DATABASE_URL ? test : test.skip;
const TIME_ZONE = "America/Sao_Paulo";
const DAY = new Date().toISOString().slice(0, 10);
/** 13:00-20:00 UTC stays inside one local day in CI (UTC) and in production. */
const at = (time: string) => new Date(`${DAY}T${time}:00.000Z`);

const clearBackoff = () =>
  prisma.$executeRawUnsafe(`DELETE FROM "ProviderBackoff" WHERE "provider" = 'spotify'`);

type FakeEvent = { id: string; start: string; end: string };

async function createWorld(
  t: TestContext,
  input: { events: FakeEvent[]; updatePolicy?: "KEEP_FILLED" | "REBUILD_DAILY"; dailyMinutes?: number },
) {
  await clearBackoff();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const email = `event-scheduler-${suffix}@example.test`;
  const user = await prisma.user.create({ data: { email } });
  for (const provider of ["spotify", "google"]) {
    await prisma.account.create({
      data: {
        userId: user.id,
        type: "oauth",
        provider,
        providerAccountId: `${provider}-${suffix}`,
        access_token: "test-token",
        expires_at: Math.floor(Date.now() / 1000) + 36_000,
        scope: "user-library-read user-read-playback-position",
      },
    });
  }
  await prisma.calendarSelection.create({
    data: { userId: user.id, googleCalendarId: "calendar", usedForDuration: true },
  });
  await prisma.sourcePlaylist.create({
    data: {
      userId: user.id,
      kind: "PODCAST",
      spotifyType: "PLAYLIST",
      spotifyId: `source-${suffix}`,
      name: "Podcasts",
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
      updatePolicy: input.updatePolicy ?? "KEEP_FILLED",
      // Due since 00:00 local: any leak of the daily trigger generates at once.
      dailyScheduleMinutes: input.dailyMinutes ?? 0,
      scheduleTimezone: TIME_ZONE,
      compositionMode: "SEQUENCE",
      podcastPercent: 100,
      sequencePattern: ["PODCAST"],
      maxEpisodesPerProgram: 10,
    },
  });
  await prisma.calendarEventCompositionPolicy.create({
    data: {
      userId: user.id,
      targetPlaylistId: target.id,
      eventCompositionPolicy: "SEQUENCE_PER_EVENT",
      remainderFillStrategy: "REPEAT_SEQUENCE",
      regenerateOnEvent: true,
      eventRegenerationLeadMinutes: 15,
    },
  });

  const world = {
    events: input.events,
    calendar: "UP" as "UP" | "DOWN",
    /** Runs on every calendar read, before it is answered. */
    onCalendarRead: null as null | ((read: number) => Promise<void> | void),
    /** Lets a test answer one Spotify request differently. */
    onSpotify: null as null | ((method: string, url: URL) => Response | undefined),
    calendarReads: 0,
    spotifyCalls: 0,
    writes: [] as string[],
    snapshot: 1,
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
  const episodes = Array.from({ length: 30 }, (_, index) => ({
    item: {
      uri: `spotify:episode:episode-${index}`,
      id: `episode-${index}`,
      name: `Episode ${index}`,
      duration_ms: 300_000,
      type: "episode",
      is_local: false,
      is_playable: true,
      show: { id: `show-${index}`, name: `Show ${index}` },
      resume_point: { fully_played: false, resume_position_ms: 0 },
    },
  }));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (request: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(request instanceof Request ? request.url : request));
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.hostname === "www.googleapis.com") {
      world.calendarReads += 1;
      await world.onCalendarRead?.(world.calendarReads);
      if (world.calendar === "DOWN") return json({ error: "down" }, 503);
      return json({
        items: world.events.map((event) => ({
          id: event.id,
          status: "confirmed",
          start: { dateTime: at(event.start).toISOString() },
          end: { dateTime: at(event.end).toISOString() },
        })),
      });
    }
    world.spotifyCalls += 1;
    const override = world.onSpotify?.(method, url);
    if (override) return override;
    if (method !== "GET") {
      world.writes.push(`${method} ${url.pathname}`);
      world.snapshot += 1;
      return json({ snapshot_id: `snapshot-${world.snapshot}` });
    }
    const episodeId = /\/episodes\/([^/]+)$/.exec(url.pathname)?.[1];
    if (episodeId) {
      return json(episodes.find((entry) => entry.item.id === episodeId)?.item ?? {});
    }
    return json({
      snapshot_id: `snapshot-${world.snapshot}`,
      items: url.pathname.includes(`source-${suffix}`) ? episodes : [],
      next: null,
    });
  }) as typeof fetch;

  const env = {
    // A tick walks every user; keep it on this test's user.
    SONORIZA_ALLOWED_EMAILS: email,
    CALENDAR_05_EVENT_REGENERATION_MODE: "ACTIVE",
  };
  const previousEnv = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);

  t.after(async () => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await clearBackoff();
    await prisma.user.delete({ where: { id: user.id } });
  });

  const approveConfiguration = async () => {
    const { assessment } = await assessCalendar03GenerationConfiguration(
      user.id,
      await assessConfiguration(user.id),
    );
    assert.deepEqual(assessment.issues, []);
    await prisma.generationRun.create({
      data: {
        userId: user.id,
        trigger: "SIMULATION",
        simulation: true,
        status: "SUCCESS",
        finishedAt: new Date(),
        summary: {
          configurationFingerprint: assessment.fingerprint,
          qualityPassed: true,
          inconclusive: false,
        },
      },
    });
  };
  await approveConfiguration();

  return Object.assign(world, {
    user,
    target,
    approveConfiguration,
    tick: async (time: string) =>
      (await runScheduledGeneration(at(time))).results.map((entry) => entry.status),
    /** One entry per whole-playlist replacement. */
    publications: () => world.writes.filter((entry) => entry.startsWith("PUT")).length,
    slots: () =>
      prisma.targetScheduleRun.findMany({
        where: { targetPlaylistId: target.id },
        orderBy: [{ startedAt: "asc" }, { id: "asc" }],
        include: { attempts: { orderBy: { attempt: "asc" } } },
      }),
    keyFor: (event: FakeEvent) =>
      eventRegenerationScheduleKey(target.id, TIME_ZONE, {
        eventId: event.id,
        startsAt: at(event.start),
        endsAt: at(event.end),
      }),
    setRegenerateOnEvent: async (regenerateOnEvent: boolean) => {
      await prisma.calendarEventCompositionPolicy.update({
        where: { userId_targetPlaylistId: { userId: user.id, targetPlaylistId: target.id } },
        data: { regenerateOnEvent },
      });
      await approveConfiguration();
    },
  });
}

const A: FakeEvent = { id: "a", start: "13:00", end: "13:40" };
const B: FakeEvent = { id: "b", start: "16:00", end: "16:30" };

for (const updatePolicy of ["KEEP_FILLED", "REBUILD_DAILY"] as const) {
  integrationTest(`#553 ${updatePolicy}: one publication per event, never the daily slot`, async (t) => {
    const world = await createWorld(t, { events: [A, B], updatePolicy });
    assert.deepEqual(await world.tick("12:40"), [], "before the lead time");
    assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
    assert.equal(world.publications(), 1);
    assert.deepEqual(await world.tick("12:50"), [], "same event is idempotent");
    assert.deepEqual(await world.tick("13:20"), [], "event in use");
    assert.deepEqual(await world.tick("14:00"), [], "waits for the next event");
    assert.deepEqual(await world.tick("15:45"), ["SUCCESS"]);
    assert.deepEqual(await world.tick("17:00"), [], "no event left keeps the playlist");
    assert.equal(world.publications(), 2);
    assert.deepEqual((await world.slots()).map((slot) => slot.scheduleKey), [
      world.keyFor(A),
      world.keyFor(B),
    ]);
  });
}

integrationTest("#553 overlapping and adjacent events are published in order, one at a time", async (t) => {
  const overlapping: FakeEvent = { id: "b", start: "13:20", end: "14:00" };
  const adjacent: FakeEvent = { id: "c", start: "14:00", end: "14:30" };
  const world = await createWorld(t, { events: [adjacent, overlapping, A] });
  assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
  assert.deepEqual(await world.tick("13:20"), [], "A still holds the playlist");
  assert.deepEqual(await world.tick("13:40"), ["SUCCESS"]);
  assert.deepEqual(await world.tick("13:50"), [], "B still holds the playlist");
  assert.deepEqual(await world.tick("14:00"), ["SUCCESS"]);
  assert.deepEqual((await world.slots()).map((slot) => slot.scheduleKey), [
    world.keyFor(A),
    world.keyFor(overlapping),
    world.keyFor(adjacent),
  ]);
});

integrationTest("#553 events under 10 minutes and empty calendars never generate", async (t) => {
  const world = await createWorld(t, { events: [{ id: "short", start: "13:00", end: "13:09" }] });
  assert.deepEqual(await world.tick("12:50"), []);
  world.events = [];
  assert.deepEqual(await world.tick("12:55"), []);
  assert.equal(world.writes.length, 0);
  assert.equal((await world.slots()).length, 0);
});

integrationTest("#553 an unreadable calendar skips the tick without falling back to the daily slot", async (t) => {
  const world = await createWorld(t, { events: [A] });
  world.calendar = "DOWN";
  assert.deepEqual(await world.tick("12:45"), []);
  assert.equal((await world.slots()).length, 0);
  world.calendar = "UP";
  assert.deepEqual(await world.tick("12:50"), ["SUCCESS"]);
});

integrationTest("#553 a calendar failure right before the write is retried and published once", async (t) => {
  const world = await createWorld(t, { events: [A] });
  // Reads per tick: scheduler decision, planning, prewrite check.
  world.onCalendarRead = (read) => {
    world.calendar = read === 3 ? "DOWN" : "UP";
  };
  assert.deepEqual(await world.tick("12:45"), ["FAILED"]);
  assert.equal(world.writes.length, 0);
  assert.deepEqual(await world.tick("12:47"), [], "respects the retry delay");
  assert.deepEqual(await world.tick("12:50"), ["SUCCESS"]);
  assert.equal(world.publications(), 1);
  const [slot] = await world.slots();
  assert.deepEqual(slot?.attempts.map((attempt) => attempt.status), ["FAILED", "SUCCESS"]);
});

integrationTest("#553 a Spotify 5xx before planning is retried and published once", async (t) => {
  const world = await createWorld(t, { events: [A] });
  world.onSpotify = (method) =>
    method === "GET" ? new Response("{}", { status: 502 }) : undefined;
  assert.deepEqual((await world.tick("12:45")).map((status) => status.split(":")[0]), ["error"]);
  world.onSpotify = null;
  assert.deepEqual(await world.tick("12:50"), ["SUCCESS"]);
  assert.equal(world.publications(), 1);
});

integrationTest("#553 an event moved during the generation is published only at its new time", async (t) => {
  const moved: FakeEvent = { id: "a", start: "13:30", end: "14:10" };
  const world = await createWorld(t, { events: [A] });
  world.onCalendarRead = (read) => {
    if (read === 3) world.events = [moved];
  };
  assert.deepEqual(await world.tick("12:45"), ["BLOCKED"]);
  assert.equal(world.writes.length, 0);
  assert.deepEqual(await world.tick("12:50"), []);
  assert.deepEqual(await world.tick("13:15"), ["SUCCESS"]);
  assert.equal(world.publications(), 1);
});

for (const moved of [false, true]) integrationTest(`#553 a restart ${moved ? "never lets a dead run hold the moved event" : "takes over an event run that died before writing"}`, async (t) => {
  const world = await createWorld(t, { events: [A] });
  const startedAt = at("12:45");
  const dead = await prisma.generationRun.create({
    data: {
      userId: world.user.id,
      trigger: "SCHEDULED",
      status: "RUNNING",
      startedAt,
      logs: { create: [{ message: "Checkpoint SOURCE_READ_START" }] },
    },
  });
  await prisma.targetScheduleRun.create({
    data: {
      userId: world.user.id,
      targetPlaylistId: world.target.id,
      scheduleKey: world.keyFor(A),
      scheduledLocalDate: DAY,
      scheduledForMinutes: 0,
      scheduleTimezone: TIME_ZONE,
      policy: "KEEP_FILLED",
      status: "RUNNING",
      attempt: 1,
      generationRunId: dead.id,
      startedAt,
      attempts: {
        create: {
          attempt: 1,
          status: "RUNNING",
          generationRunId: dead.id,
          startedAt,
          details: {
            schedulerOwnerId: "standalone:1:previous-process",
            schedulerInstanceId: "standalone",
            checkpoint: "GENERATION_LINKED",
          },
        },
      },
    },
  });
  if (moved) world.events = [{ id: "a", start: "12:55", end: "13:35" }];
  assert.deepEqual(await world.tick("12:50"), ["SUCCESS"]);
  assert.equal(world.publications(), 1);
  if (moved) return;
  const [slot, ...others] = await world.slots();
  assert.equal(others.length, 0);
  assert.deepEqual(slot?.attempts.map((attempt) => attempt.status), ["FAILED", "SUCCESS"]);
  assert.equal(
    (await prisma.generationRun.findUniqueOrThrow({ where: { id: dead.id } })).status,
    "FAILED",
  );
});

integrationTest("#553 simultaneous ticks publish the event once", async (t) => {
  const world = await createWorld(t, { events: [A] });
  const results = await Promise.all([world.tick("12:45"), world.tick("12:45")]);
  assert.deepEqual(results.flat(), ["SUCCESS"]);
  assert.equal(world.publications(), 1);
});

integrationTest("#553 a tick during a generation never starts a second one for the target", async (t) => {
  for (const change of ["MOVED", "BACK_TO_DAILY"] as const) {
    await t.test(change, async (t) => {
      const world = await createWorld(t, { events: [A] });
      let nested: string[] | null = null;
      world.onCalendarRead = async (read) => {
        if (read !== 3) return;
        if (change === "MOVED") world.events = [{ id: "a", start: "12:55", end: "13:35" }];
        else await world.setRegenerateOnEvent(false);
        nested = await world.tick("12:50");
      };
      const outer = await world.tick("12:45");
      assert.deepEqual(nested, [], "the running generation owns the target");
      assert.deepEqual(outer, [change === "MOVED" ? "BLOCKED" : "SUCCESS"]);
    });
  }
});

integrationTest("#553 an event that failed for good does not hold the next one", async (t) => {
  const long: FakeEvent = { id: "a", start: "13:00", end: "16:00" };
  const inside: FakeEvent = { id: "b", start: "14:00", end: "14:30" };
  const world = await createWorld(t, { events: [long, inside] });
  world.onSpotify = (method) =>
    method === "GET" ? new Response("{}", { status: 502 }) : undefined;
  for (const time of ["12:45", "12:50", "12:55"]) {
    assert.equal((await world.tick(time)).length, 1);
  }
  world.onSpotify = null;
  assert.deepEqual(await world.tick("13:00"), [], "attempts are exhausted");
  assert.deepEqual(await world.tick("13:45"), ["SUCCESS"]);
  assert.deepEqual((await world.slots()).map((slot) => slot.status), ["FAILED", "SUCCESS"]);
});

integrationTest("#553 switching modes keeps exactly one automatic trigger", async (t) => {
  const world = await createWorld(t, { events: [A, B] });
  assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
  await world.setRegenerateOnEvent(false);
  assert.deepEqual(await world.tick("13:45"), ["SUCCESS"], "the daily slot of the day runs once");
  assert.deepEqual(await world.tick("13:50"), []);
  assert.deepEqual(await world.tick("15:45"), [], "events no longer trigger");
  await world.setRegenerateOnEvent(true);
  assert.deepEqual(await world.tick("15:50"), ["SUCCESS"]);
  process.env.CALENDAR_05_EVENT_REGENERATION_MODE = "OFF";
  assert.deepEqual(await world.tick("15:55"), [], "operator switch off: daily slot already ran");
  assert.deepEqual((await world.slots()).map((slot) => slot.scheduleKey), [
    world.keyFor(A),
    `${world.target.id}:${DAY}`,
    world.keyFor(B),
  ]);
});

const limited = (retryAfter: string) =>
  new Response(JSON.stringify({ error: { status: 429, message: "Too many requests" } }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": retryAfter },
  });

integrationTest("#553 a brief 429 is absorbed within the same event generation", async (t) => {
  const world = await createWorld(t, { events: [A] });
  let rejected = 0;
  world.onSpotify = (method) => (method === "GET" && rejected++ === 0 ? limited("1") : undefined);
  assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
  assert.equal(world.publications(), 1);
});

for (const phase of ["PREFLIGHT", "SOURCES", "WRITE"] as const) {
  integrationTest(`#553 a long 429 during ${phase} stops the event without repeating calls, and the next event recovers`, async (t) => {
    const world = await createWorld(t, { events: [A, B] });
    const hits = (method: string, url: URL) =>
      phase === "WRITE"
        ? method !== "GET"
        : method === "GET" && (phase === "PREFLIGHT" || url.pathname.includes("source-"));
    world.onSpotify = (method, url) =>
      hits(method, url) ? limited("3600") : undefined;
    assert.equal((await world.tick("12:45")).length, 1);
    assert.equal(world.publications(), 0);
    assert.equal((await getActiveSpotifyBackoff())?.reason, "RATE_LIMITED");
    const calls = world.spotifyCalls;
    for (const time of ["12:50", "12:55", "13:00"]) assert.deepEqual(await world.tick(time), []);
    assert.equal(world.spotifyCalls, calls, "no further Spotify calls for this event");
    const [slot] = await world.slots();
    assert.equal(slot?.status, phase === "WRITE" ? "PARTIAL" : "BLOCKED");
    assert.equal(slot?.attempts.length, 1);
    world.onSpotify = null;
    await clearBackoff();
    assert.deepEqual(await world.tick("15:45"), ["SUCCESS"]);
    assert.equal(world.publications(), 1);
  });
}

const moveTo = (start: string, end: string): FakeEvent => ({ id: "a", start, end });

integrationTest("#553 a published event that only shifts a little keeps its playlist", async (t) => {
  const world = await createWorld(t, { events: [A, B] });
  assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
  world.events = [moveTo("13:10", "13:50"), B];
  assert.deepEqual(await world.tick("12:55"), [], "10 minutes");
  // 20 minutes from the published time, although only 10 from the last one.
  world.events = [moveTo("13:20", "14:00"), B];
  assert.deepEqual(await world.tick("13:05"), ["SUCCESS"], "small shifts do not add up");
  world.events = [moveTo("13:25", "14:05"), B];
  assert.deepEqual(await world.tick("13:10"), [], "compared with the new publication");
  assert.deepEqual(await world.tick("15:45"), ["SUCCESS"], "the next event still generates");
  assert.equal(world.publications(), 3);
});

integrationTest("#553 a started event never has its playlist replaced by a new time", async (t) => {
  const world = await createWorld(t, { events: [A] });
  assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
  world.events = [moveTo("13:34", "14:30")];
  assert.deepEqual(await world.tick("13:35"), []);
  assert.deepEqual(await world.tick("14:25"), []);
  assert.equal(world.publications(), 1);
});

integrationTest("#553 real changes before the start still regenerate", async (t) => {
  for (const [name, moved, time] of [
    ["moved by more than 15 minutes", moveTo("14:00", "14:40"), "13:45"],
    ["much longer at the same start", moveTo("13:00", "14:30"), "12:50"],
  ] as const) {
    await t.test(name, async (t) => {
      const world = await createWorld(t, { events: [A] });
      assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
      world.events = [moved];
      assert.deepEqual(await world.tick(time), ["SUCCESS"]);
      assert.equal(world.publications(), 2);
    });
  }
});

integrationTest("#553 a shifted event regenerates when another event took the playlist", async (t) => {
  const between: FakeEvent = { id: "b", start: "13:00", end: "13:20" };
  const world = await createWorld(t, { events: [A] });
  assert.deepEqual(await world.tick("12:45"), ["SUCCESS"]);
  world.events = [between, moveTo("13:30", "14:10")];
  assert.deepEqual(await world.tick("12:50"), ["SUCCESS"], "B takes the playlist");
  world.events = [moveTo("13:10", "13:50")];
  assert.deepEqual(await world.tick("13:25"), ["SUCCESS"]);
  assert.equal(world.publications(), 3);
});

integrationTest("#553 an event that was never published regenerates at its new time", async (t) => {
  const world = await createWorld(t, { events: [A] });
  world.onSpotify = (method) => (method === "GET" ? limited("3600") : undefined);
  assert.equal((await world.tick("12:45")).length, 1);
  world.onSpotify = null;
  await clearBackoff();
  world.events = [moveTo("13:05", "13:45")];
  assert.deepEqual(await world.tick("12:50"), ["SUCCESS"]);
});
