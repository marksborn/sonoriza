import assert from "node:assert/strict";
import test from "node:test";

import { factualCooldownDisplay, hasLastFmProRequired } from "../factual-cooldown-status";
import { withLastFmTransientRetry } from "./backfill";
import { LastFmClient } from "./client";
import { LASTFM_PRO_REQUIRED, LastFmProRequiredError } from "./errors";
import { LastFmSimilarityClient } from "./similarity";

test("both Last.fm clients classify error 33 without exposing provider text or retrying", async () => {
  for (const status of [200, 403]) {
    for (const kind of ["history", "similarity"] as const) {
      let calls = 0;
      const fetchImpl: typeof fetch = async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: 33, message: "SECRET provider payload" }), { status });
      };
      const request = kind === "history"
        ? () => new LastFmClient({ apiKey: "SECRET-key", fetchImpl }).getUserInfo("SECRET-user")
        : () => new LastFmSimilarityClient({ apiKey: "SECRET-key", fetchImpl }).getSimilarArtists({ artistName: "example" });

      await assert.rejects(
        () => withLastFmTransientRetry<unknown>(request, { maxAttempts: 3, baseDelayMs: 0 }),
        (error: unknown) => {
          assert.ok(error instanceof LastFmProRequiredError);
          assert.equal(error.code, LASTFM_PRO_REQUIRED);
          assert.equal(error.message, LASTFM_PRO_REQUIRED);
          assert.doesNotMatch(String(error), /SECRET/);
          return true;
        },
      );
      assert.equal(calls, 1);
    }
  }
});

test("similarity client stops further provider calls for the same acquisition and a new client can recover", async () => {
  let calls = 0;
  let proActive = false;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify(proActive
      ? { similarartists: { artist: [] } }
      : { error: 33, message: "private" }), { status: 200 });
  };
  const client = new LastFmSimilarityClient({ apiKey: "test-key", fetchImpl });
  await assert.rejects(() => client.getSimilarArtists({ artistName: "one" }), LastFmProRequiredError);
  await assert.rejects(() => client.getSimilarArtists({ artistName: "two" }), LastFmProRequiredError);
  await assert.rejects(() => client.getSimilarTracks({ artistName: "three", trackName: "track" }), LastFmProRequiredError);
  assert.equal(calls, 1);

  proActive = true;
  const recheck = new LastFmSimilarityClient({ apiKey: "test-key", fetchImpl });
  assert.deepEqual(await recheck.getSimilarArtists({ artistName: "one" }), []);
  assert.equal(calls, 2);
});

test("code 33 without a provider message still yields the safe diagnosis", async () => {
  const client = new LastFmClient({
    apiKey: "test-key",
    fetchImpl: async () => new Response(JSON.stringify({ error: 33 }), { status: 200 }),
  });
  await assert.rejects(() => client.getUserInfo("test-user"), LastFmProRequiredError);
});

test("only an exact and recognized factual summary triggers the Pro warning", () => {
  const factual = {
    policyVersion: "music-repeat-lastfm-factual-v1",
    source: "LASTFM_SCROBBLE",
    status: "PROVIDER_UNAVAILABLE",
    failure: LASTFM_PRO_REQUIRED,
  };
  assert.equal(hasLastFmProRequired({ musicRepeatLastFmFactual: factual }), true);
  assert.equal(hasLastFmProRequired({ musicRepeatLastFmFactual: { ...factual, failure: "LASTFM_PRO_REQUIRED SECRET" } }), false);
  assert.equal(hasLastFmProRequired({ musicRepeatLastFmFactual: { ...factual, source: "OTHER" } }), false);
  assert.equal(hasLastFmProRequired({ musicRepeatLastFmFactual: { ...factual, status: "READY_ACTIVE" } }), false);
  assert.equal(hasLastFmProRequired({ musicRepeatLastFmFactual: { ...factual, policyVersion: "unknown" } }), false);
  assert.equal(hasLastFmProRequired(null), false);
});

test("history and simulation show a safe recovery action for the exact error code", () => {
  for (const simulation of [false, true]) {
    const display = factualCooldownDisplay({
      summary: {
        musicRepeatLastFmFactual: {
          policyVersion: "music-repeat-lastfm-factual-v1",
          source: "LASTFM_SCROBBLE",
          status: "PROVIDER_UNAVAILABLE",
          configuredMode: "ACTIVE",
          effectiveMode: "SHADOW",
          failure: LASTFM_PRO_REQUIRED,
        },
      },
      runStatus: "FAILED",
      simulation,
    });
    assert.equal(display.state, "UNCONFIRMED");
    assert.match(display.label, /Last\.fm Pro/);
    assert.match(display.description, /conta proprietária da chave/);
  }
});
