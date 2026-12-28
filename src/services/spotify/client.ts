import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import type { Candidate } from "@/services/playlist-planner";
import { assertAudiobookPlaylistMutationAllowed } from "@/services/audiobooks/playlist-write-guard";
import { parseSpotifyPlaylistItemsMutation } from "@/services/audiobooks/playlist-write-guard";
import { audiobookGuardedWriteToken, withAudiobookWriteAdmission } from "@/services/audiobooks/write-admission";
import { prismaAudiobookWriteFenceStore } from "@/services/audiobooks/write-admission-store";
import { audiobookPreservingPermitAllows } from "@/services/audiobooks/d13-preserving-writer";

import {
  canWaitOutRateLimit,
inferSpotifyOperation,
  SpotifyApiError,
  type SpotifyRequestMetrics,
  type SpotifySourceReadMetrics,
} from "./errors";
import { readPlayableMusicCandidate } from "./music-availability";
import type { EpisodePlaybackResponse } from "./podcast-authoritative-state";
import { spotifyEpisodeIdFromUri } from "./podcast-listening-state";
import { decodeMusicSourceCache, encodeMusicSourceCache } from "./source-cache";
import { spotifyRequestAttempt } from "./request";
import { getSpotifyAccessToken } from "./token";

const API = "https://api.spotify.com/v1";
const MAX_RATE_LIMIT_RETRIES = 1;
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 1;
const RETRY_JITTER_MAX_MS = 250;
// A transient upstream failure on a critical GET should recover within the
// same scheduled attempt when possible. Cap retries and total backoff per
// request; never automatically retry Spotify mutations.
const MAX_CRITICAL_GET_5XX_RETRIES = 3;
const CRITICAL_GET_5XX_BASE_WAIT_MS = 1_000;
const CRITICAL_GET_5XX_MAX_WAIT_MS = 4_000;

export interface SpotifyPlaylistSummary {
  id: string;
  name: string;
  ownerId?: string;
  ownerName?: string;
  collaborative: boolean;
  public: boolean | null;
}

export interface FollowedArtistSummary {
  id: string;
  name: string;
}

interface FollowedArtistsPage {
  items?: { id?: string; name?: string }[];
  next?: string | null;
  total?: number;
}

export interface SpotifyShowSummary {
  id: string;
  name: string;
  publisher?: string;
}

export interface SpotifyPlaylistPage {
  items: SpotifyPlaylistSummary[];
  offset: number;
  limit: number;
  nextOffset: number | null;
  previousOffset: number | null;
}

export interface PodcastCandidateBatch {
  candidates: Candidate[];
  playbackPositionMissingCount: number;
  fullyPlayedSkippedCount: number;
}

export type SpotifyTargetPlaylistContentItem = {
  position: number;
  uri: string | null;
  type: "MUSIC" | "PODCAST" | null;
  title?: string;
  subtitle?: string;
  musicCandidate?: Candidate | null;
  spotifyEpisodeId?: string | null;
  programId?: string | null;
  originalDurationMs?: number;
  providerResumePositionMs?: number | null;
  providerFullyPlayed?: boolean | null;
  removableByUri: boolean;
};

export type SpotifyTargetPlaylistState = {
  snapshotId: string;
  items: SpotifyTargetPlaylistContentItem[];
};

/**
 * Thin Spotify Web API client scoped to a single user. It transparently
 * refreshes the access token and exposes just what the engine and configuration
 * UI need: discover source content, read podcast progress and (re)write target
 * playlists.
 */
export class SpotifyClient {
  private quotaExceeded = false;
  private readonly memoizedReads = new Map<string, Promise<unknown>>();
  private readonly requestMetrics: SpotifyRequestMetrics = {
    totalCalls: 0,
    callsByOperation: {},
    rateLimitedCount: 0,
    quotaExceededCount: 0,
    retries: 0,
    retryWaitMs: 0,
    criticalGet5xxRetries: 0,
    criticalGet5xxRecoveries: 0,
    circuitOpenSkips: 0,
    cacheHits: 0,
    cacheMisses: 0,
    memoizedReadHits: 0,
    sourceReads: {},
  };

  private constructor(
    private readonly accessToken: string,
    private readonly userId: string | null = null,
  ) {}

  static async forUser(userId: string): Promise<SpotifyClient> {
    return new SpotifyClient(await getSpotifyAccessToken(userId), userId);
  }

  getRequestMetrics(): SpotifyRequestMetrics {
    return {
      ...this.requestMetrics,
      callsByOperation: { ...this.requestMetrics.callsByOperation },
      sourceReads: Object.fromEntries(
        Object.entries(this.requestMetrics.sourceReads).map(([key, value]) => [
          key,
          { ...value },
        ]),
      ),
    };
  }

  private sourceMetrics(sourceKey: string): SpotifySourceReadMetrics {
    return (this.requestMetrics.sourceReads[sourceKey] ??= {
      pagesRead: 0,
      cacheHits: 0,
      cacheMisses: 0,
      snapshotUnchanged: 0,
      snapshotChanged: 0,
      memoizedHits: 0,
      cacheWrites: 0,
      cacheWriteFailures: 0,
    });
  }

  private memoizeRead<T>(
    key: string,
    sourceKey: string,
    load: () => Promise<T>,
  ): Promise<T> {
    const existing = this.memoizedReads.get(key);
    if (existing) {
      this.requestMetrics.memoizedReadHits += 1;
      this.sourceMetrics(sourceKey).memoizedHits += 1;
      return existing as Promise<T>;
    }

    const promise = load();
    this.memoizedReads.set(key, promise);
    return promise;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const method = (init?.method ?? "GET").toUpperCase();
    const operation = inferSpotifyOperation(path, method);

    if (this.quotaExceeded && method === "GET") {
      this.requestMetrics.circuitOpenSkips += 1;
      throw new SpotifyApiError({
        kind: "QUOTA_EXCEEDED",
        status: 429,
        method,
        operation,
        reason: "QUOTA_EXCEEDED",
        retryable: false,
        message: `Spotify API quota already exceeded earlier in this run; ${operation} was not requested again`,
      });
    }

    let rateLimitRetries = 0;
    let transientReadRetries = 0;

    while (true) {
      this.requestMetrics.totalCalls += 1;
      this.requestMetrics.callsByOperation[operation] =
        (this.requestMetrics.callsByOperation[operation] ?? 0) + 1;

      let error: SpotifyApiError;
      try {
        // AUDIOBOOK-02: guard at the last shared Spotify write boundary, on
        // every attempt, including retries and calls outside generation jobs.
        // A database error fails closed; there is no permissive fallback.
        await assertAudiobookPlaylistMutationAllowed(
          { userId: this.userId, path, method },
          async (userId, spotifyPlaylistId) => {
            const overlay = await prisma.targetAudiobookOverlay.findUnique({
              where: { userId_spotifyPlaylistId: { userId, spotifyPlaylistId } },
              select: { id: true },
            });
            if (overlay) return true;
            // Gate D.7: conservative read fence. A USER_DECLARED_UNVERIFIED
            // note does not verify a Spotify book, but we must not overwrite
            // that user's potentially opaque remote audiobook by accident.
            const note = await prisma.targetAudiobookManualNotebook.findFirst({
              where: { userId, target: { spotifyPlaylistId } },
              select: { id: true },
            });
            if (note) return true;
            // D.9.2: an archived reading remains a durable remote no-write
            // marker even when rollout flags are later disabled. Completion
            // is local and never proves the opaque Spotify item was removed.
            const archived = await prisma.userAudiobookCompletedReading.findFirst({
              where: { userId, spotifyPlaylistId }, select: { id: true },
            });
            if (archived) return true;
            // D.12: library associations survive book completion, and are
            // protective independent of feature-flag rollback.
            const linked = await prisma.userAudiobookLibraryTarget.findFirst({
              where: { userId, spotifyPlaylistId }, select: { id: true },
            });
            // D.13: only the preserving writer may DELETE/POST by URI on a
            // library-protected playlist; PUT/PATCH stay blocked.
            if (linked && audiobookPreservingPermitAllows(userId, spotifyPlaylistId, method)) {
              return false;
            }
            return linked !== null;
          },
        );
        // Dormant until explicitly approved. The first phase's read-only
        // guard remains active even if the gate is disabled after migration.
        // ACTIVE serializes remote writes against manual audiobook linking.
        if (
          process.env.AUDIOBOOK02_WRITE_FENCE_MODE === "ACTIVE" &&
          parseSpotifyPlaylistItemsMutation(path, method)
        ) {
          return await withAudiobookWriteAdmission(
            { userId: this.userId, path, method },
            prismaAudiobookWriteFenceStore,
            () => spotifyRequestAttempt<T>({
              accessToken: this.accessToken,
              path,
              method,
              operation,
              init,
              writeAdmissionToken: audiobookGuardedWriteToken,
            }),
          );
        }
        const response = await spotifyRequestAttempt<T>({
          accessToken: this.accessToken,
          path,
          method,
          operation,
          init,
        });
        if (transientReadRetries > 0) {
          this.requestMetrics.criticalGet5xxRecoveries =
            (this.requestMetrics.criticalGet5xxRecoveries ?? 0) + 1;
          // Deliberately omit path/URI and tokens from operational logs.
          console.info("Spotify critical GET recovered from 5xx", {
            operation,
            requestAttempts: transientReadRetries + 1,
          });
        }
        return response;
      } catch (requestError) {
        if (!(requestError instanceof SpotifyApiError)) throw requestError;
        error = requestError;
      }

      if (error.kind === "QUOTA_EXCEEDED") {
        this.requestMetrics.quotaExceededCount += 1;
        this.quotaExceeded = true;
        throw error;
      }

      if (error.kind === "RATE_LIMITED") {
        this.requestMetrics.rateLimitedCount += 1;
        if (rateLimitRetries < MAX_RATE_LIMIT_RETRIES && canWaitOutRateLimit(error)) {
          rateLimitRetries += 1;
          const waitMs =
            Math.max(
              0,
              error.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS,
            ) * 1000 + Math.floor(Math.random() * (RETRY_JITTER_MAX_MS + 1));
          this.requestMetrics.retries += 1;
          this.requestMetrics.retryWaitMs += waitMs;
          await sleep(waitMs);
          continue;
        }
      }

      if (
        method === "GET" &&
        error.kind === "HTTP_ERROR" &&
        [502, 503, 504].includes(error.status) &&
        (operation === "playlist-items" ||
          operation === "playlist-metadata" ||
          operation === "episode-state") &&
        transientReadRetries < MAX_CRITICAL_GET_5XX_RETRIES
      ) {
        transientReadRetries += 1;
        const waitMs =
          Math.min(
            CRITICAL_GET_5XX_MAX_WAIT_MS,
            CRITICAL_GET_5XX_BASE_WAIT_MS * 2 ** (transientReadRetries - 1),
          ) + Math.floor(Math.random() * (RETRY_JITTER_MAX_MS + 1));
        this.requestMetrics.retries += 1;
        this.requestMetrics.criticalGet5xxRetries =
          (this.requestMetrics.criticalGet5xxRetries ?? 0) + 1;
        this.requestMetrics.retryWaitMs += waitMs;
        // Does not expose episode IDs, playlist IDs, access tokens, or URLs.
        console.warn("Spotify critical GET transient 5xx; retrying", {
          operation,
          status: error.status,
          retry: transientReadRetries,
          waitMs,
        });
        await sleep(waitMs);
        continue;
      }

      throw error;
    }
  }

  /**
   * One page of playlists visible to the current user.
   * Used by quota-aware interactive UIs that must not eagerly traverse
   * the user's complete library.
   */
  async listCurrentUserPlaylistsPage(
    requestedOffset = 0,
    requestedLimit = 12,
  ): Promise<SpotifyPlaylistPage> {
    const offset = Math.max(0, Math.floor(requestedOffset));
    const limit = Math.min(
      50,
      Math.max(1, Math.floor(requestedLimit)),
    );

    const page: SpotifyPage<PlaylistSummaryResponse> =
      await this.request(
        `/me/playlists?limit=${limit}&offset=${offset}`,
      );

    const items: SpotifyPlaylistSummary[] = [];

    for (const playlist of page.items) {
      if (!playlist?.id || !playlist.name) continue;

      items.push({
        id: playlist.id,
        name: playlist.name,
        ownerId: playlist.owner?.id,
        ownerName: playlist.owner?.display_name,
        collaborative: Boolean(playlist.collaborative),
        public: playlist.public ?? null,
      });
    }

    return {
      items,
      offset,
      limit,
      nextOffset: page.next ? offset + limit : null,
      previousOffset:
        offset > 0 ? Math.max(0, offset - limit) : null,
    };
  }

  /** Playlists owned or followed by the current user. */
  async listCurrentUserPlaylists(): Promise<SpotifyPlaylistSummary[]> {
    const playlists: SpotifyPlaylistSummary[] = [];
    let url: string | null = "/me/playlists?limit=50";

    while (url) {
      const page: SpotifyPage<PlaylistSummaryResponse> = await this.request(url);
      for (const playlist of page.items) {
        if (!playlist?.id || !playlist.name) continue;
        playlists.push({
          id: playlist.id,
          name: playlist.name,
          ownerId: playlist.owner?.id,
          ownerName: playlist.owner?.display_name,
          collaborative: Boolean(playlist.collaborative),
          public: playlist.public ?? null,
        });
      }
      url = page.next ? stripBase(page.next) : null;
    }

    return playlists;
  }

  /** Shows saved in the current user's library. Requires user-library-read. */
  async listSavedShows(): Promise<SpotifyShowSummary[]> {
    const shows: SpotifyShowSummary[] = [];
    let url: string | null = "/me/shows?limit=50";

    while (url) {
      const page: SpotifyPage<SavedShowResponse> = await this.request(url);
      for (const item of page.items) {
        const show = item?.show;
        if (!show?.id || !show.name) continue;
        shows.push({
          id: show.id,
          name: show.name,
          publisher: show.publisher,
        });
      }
      url = page.next ? stripBase(page.next) : null;
    }

    return shows;
  }

  /** Current Spotify version identifier for a playlist. */
  async getPlaylistSnapshotId(playlistId: string): Promise<string> {
    const playlist = await this.request<{ snapshot_id: string }>(
      `/playlists/${playlistId}?fields=snapshot_id`,
    );
    if (!playlist.snapshot_id) {
      throw new Error(`Spotify playlist ${playlistId} returned no snapshot_id`);
    }
    return playlist.snapshot_id;
  }

  /** All non-local tracks of a playlist, mapped to music candidates. */
  async getPlaylistTracks(playlistId: string): Promise<Candidate[]> {
    const sourceKey = `PLAYLIST:${playlistId}`;
    return this.memoizeRead(`playlist-tracks:${playlistId}`, sourceKey, () =>
      this.getPlaylistTracksCached(playlistId, sourceKey),
    );
  }

  private async getPlaylistTracksCached(
    playlistId: string,
    sourceKey: string,
  ): Promise<Candidate[]> {
    if (!this.userId) {
      return (await this.loadPlaylistTracks(playlistId, sourceKey)).candidates;
    }

    const source = await prisma.sourcePlaylist.findFirst({
      where: {
        userId: this.userId,
        kind: "MUSIC",
        spotifyType: "PLAYLIST",
        spotifyId: playlistId,
        enabled: true,
      },
      select: {
        id: true,
        spotifySnapshotId: true,
        cachedCandidates: true,
      },
    });

    if (!source) {
      return (await this.loadPlaylistTracks(playlistId, sourceKey)).candidates;
    }

    const sourceMetrics = this.sourceMetrics(sourceKey);
    const snapshotBefore = await this.getPlaylistSnapshotId(playlistId);
    const snapshotMatches = source.spotifySnapshotId === snapshotBefore;
    const cached = snapshotMatches
      ? decodeMusicSourceCache(source.cachedCandidates)
      : null;

    if (cached !== null) {
      this.requestMetrics.cacheHits += 1;
      sourceMetrics.cacheHits += 1;
      sourceMetrics.snapshotUnchanged += 1;
      return cached;
    }

    this.requestMetrics.cacheMisses += 1;
    sourceMetrics.cacheMisses += 1;
    if (source.spotifySnapshotId) {
      if (snapshotMatches) sourceMetrics.snapshotUnchanged += 1;
      else sourceMetrics.snapshotChanged += 1;
    }

    const loaded = await this.loadPlaylistTracks(playlistId, sourceKey);
    const candidates = loaded.candidates;
    const snapshotAfter = await this.getPlaylistSnapshotId(playlistId);
    if (snapshotAfter !== snapshotBefore) {
      throw new Error(
        `Spotify playlist ${playlistId} changed while its items were being read; collection marked incomplete`,
      );
    }

    try {
      await prisma.sourcePlaylist.update({
        where: { id: source.id },
        data: {
          spotifySnapshotId: snapshotAfter,
          cachedCandidates: encodeMusicSourceCache(
            candidates,
            loaded.unavailableTrackCount,
          ) as Prisma.InputJsonValue,
          cacheUpdatedAt: new Date(),
        },
      });
      sourceMetrics.cacheWrites += 1;
    } catch {
      // Cache persistence is an optimization. Freshly collected candidates are
      // still safe for this run even if the cache itself could not be updated.
      sourceMetrics.cacheWriteFailures += 1;
    }

    return candidates;
  }

  private async loadPlaylistTracks(
    playlistId: string,
    sourceKey: string,
  ): Promise<{ candidates: Candidate[]; unavailableTrackCount: number }> {
    const candidates: Candidate[] = [];
    let unavailableTrackCount = 0;
    let url: string | null =
      `/playlists/${playlistId}/items?market=from_token&limit=50&fields=next,items(item(id,uri,name,duration_ms,is_local,type,is_playable,restrictions(reason),linked_from(id),artists(id,name),album(id,name)))`;

    while (url) {
      const page: SpotifyPage<PlaylistItem> = await this.request(url);
      this.sourceMetrics(sourceKey).pagesRead += 1;
      for (const item of page.items) {
        const result = readPlayableMusicCandidate(item.item);
        if (result.unavailable) unavailableTrackCount += 1;
        if (result.candidate) candidates.push(result.candidate);
      }
      url = page.next ? stripBase(page.next) : null;
    }
    return { candidates, unavailableTrackCount };
  }

  /** Episodes contained in a regular Spotify playlist. */
  async getPlaylistEpisodes(
    playlistId: string,
    includePlayed = false,
  ): Promise<PodcastCandidateBatch> {
    const sourceKey = `PLAYLIST:${playlistId}`;
    return this.memoizeRead(
      `playlist-episodes:${playlistId}:${includePlayed}`,
      sourceKey,
      () => this.loadPlaylistEpisodes(playlistId, includePlayed, sourceKey),
    );
  }

  private async loadPlaylistEpisodes(
    playlistId: string,
    includePlayed: boolean,
    sourceKey: string,
  ): Promise<PodcastCandidateBatch> {
    const collector = createPodcastCollector(includePlayed);
    let url: string | null =
      `/playlists/${playlistId}/items?limit=50&fields=next,items(item(uri,name,duration_ms,is_local,type,is_playable,show(id,name),resume_point(fully_played,resume_position_ms)))`;

    while (url) {
      const page: SpotifyPage<PlaylistItem> = await this.request(url);
      this.sourceMetrics(sourceKey).pagesRead += 1;
      for (const item of page.items) {
        const episode = item.item;
        if (!episode || episode.is_local || episode.type !== "episode") continue;
        collector.add(episode);
      }
      url = page.next ? stripBase(page.next) : null;
    }

    return collector.result();
  }

  /** All episodes of one show, with playback state and remaining time. */
  async getShowEpisodes(
    showId: string,
    includePlayed = false,
  ): Promise<PodcastCandidateBatch> {
    const sourceKey = `SHOW:${showId}`;
    return this.memoizeRead(`show-episodes:${showId}:${includePlayed}`, sourceKey, () =>
      this.loadShowEpisodes(showId, includePlayed, sourceKey),
    );
  }

  private async loadShowEpisodes(
    showId: string,
    includePlayed: boolean,
    sourceKey: string,
  ): Promise<PodcastCandidateBatch> {
    const collector = createPodcastCollector(includePlayed, showId);
    let url: string | null = `/shows/${showId}/episodes?limit=50`;

    while (url) {
      const page: SpotifyPage<EpisodeResponse> = await this.request(url);
      this.sourceMetrics(sourceKey).pagesRead += 1;
      for (const episode of page.items) {
        if (!episode) continue;
        collector.add(episode);
      }
      url = page.next ? stripBase(page.next) : null;
    }

    return collector.result();
  }

  /** Native Spotify "Your Episodes" library (`GET /me/episodes`). */
  async getSavedEpisodes(
    includePlayed = false,
  ): Promise<PodcastCandidateBatch> {
    const sourceKey = "SAVED_EPISODES";
    return this.memoizeRead(`saved-episodes:${includePlayed}`, sourceKey, () =>
      this.loadSavedEpisodes(includePlayed, sourceKey),
    );
  }

  private async loadSavedEpisodes(
    includePlayed: boolean,
    sourceKey: string,
  ): Promise<PodcastCandidateBatch> {
    const collector = createPodcastCollector(includePlayed);
    let url: string | null = "/me/episodes?limit=50";

    while (url) {
      const page: SpotifyPage<SavedEpisodeResponse> = await this.request(url);
      this.sourceMetrics(sourceKey).pagesRead += 1;
      for (const item of page.items) {
        if (!item?.episode) continue;
        collector.add(item.episode);
      }
      url = page.next ? stripBase(page.next) : null;
    }

    return collector.result();
  }

  /**
   * SCHEDULE-03: authoritative playback state for a single episode via
   * `GET /episodes/{id}`. Routed through the instrumented request path so the
   * pre-write revalidation reads are counted in the run's Spotify metrics
   * (calls, retries, rate limits) instead of a private `fetch`.
   */
  /**
   * RELEASES-01: an artist's most recent albums and singles (first page only;
   * Spotify returns them newest first). Read-only.
   */
  async getArtistRecentReleases(artistId: string): Promise<ArtistReleaseResponse[]> {
    const page: SpotifyPage<ArtistReleaseResponse> = await this.request(
      `/artists/${encodeURIComponent(artistId)}/albums?include_groups=album,single&market=from_token&limit=10`,
    );
    return page.items;
  }

  /**
   * #564 Gate A: artists the user follows (scope user-follow-read), cursor
   * paginated. Read-only; the list only bounds a candidate catalog and is
   * never taste evidence (PERSONAL decision §8.1).
   */
  async listFollowedArtists(maxPages = 50): Promise<{
    artists: FollowedArtistSummary[];
    total: number | null;
    pagesRead: number;
  }> {
    const artists: FollowedArtistSummary[] = [];
    let total: number | null = null;
    let url: string | null = "/me/following?type=artist&limit=50";
    let pagesRead = 0;
    while (url && pagesRead < maxPages) {
      const response: { artists?: FollowedArtistsPage } = await this.request(url);
      pagesRead += 1;
      const page = response.artists;
      if (!page) break;
      if (typeof page.total === "number") total = page.total;
      for (const item of page.items ?? []) {
        if (item?.id && item.name) artists.push({ id: item.id, name: item.name });
      }
      url = page.next ? stripBase(page.next) : null;
    }
    return { artists, total, pagesRead };
  }

  /** #564 Gate A: one page of an artist's albums/singles, with the total. */
  async getArtistAlbumsPage(
    artistId: string,
    offset = 0,
  ): Promise<{ items: ArtistReleaseResponse[]; total: number | null }> {
    const page: SpotifyPage<ArtistReleaseResponse> & { total?: number } = await this.request(
      `/artists/${encodeURIComponent(artistId)}/albums?include_groups=album,single&market=from_token&limit=10&offset=${offset}`,
    );
    return { items: page.items, total: typeof page.total === "number" ? page.total : null };
  }

  /** RELEASES-01: tracks of one release (single-item endpoint since Feb 2026). */
  async getReleaseTracks(albumId: string): Promise<ReleaseTrackResponse[]> {
    const page: SpotifyPage<ReleaseTrackResponse> = await this.request(
      `/albums/${encodeURIComponent(albumId)}/tracks?market=from_token&limit=50`,
    );
    return page.items;
  }

  /**
   * AUDIOBOOK-02 D.14: chapters of an audiobook with the user's per-chapter
   * resume_point (scope user-read-playback-position). Read-only, paginated.
   */
  async getAudiobookChapters(audiobookId: string): Promise<AudiobookChapterResponse[]> {
    const chapters: AudiobookChapterResponse[] = [];
    let url: string | null =
      `/audiobooks/${encodeURIComponent(audiobookId)}/chapters?market=from_token&limit=50`;
    for (let page = 0; url && page < 20; page += 1) {
      const response: SpotifyPage<AudiobookChapterResponse> = await this.request(url);
      chapters.push(...response.items);
      url = response.next ? stripBase(response.next) : null;
    }
    return chapters;
  }

  async getEpisodePlaybackState(
    episodeId: string,
  ): Promise<EpisodePlaybackResponse> {
    return this.request<EpisodePlaybackResponse>(
      `/episodes/${encodeURIComponent(episodeId)}?market=from_token`,
    );
  }

  /**
   * Reads the current mixed contents of a target playlist under one stable
   * snapshot. SCHEDULE-01 never treats a playlist that changed mid-read as a
   * complete source of truth.
   */
  async getTargetPlaylistState(playlistId: string): Promise<SpotifyTargetPlaylistState> {
    const snapshotBefore = await this.getPlaylistSnapshotId(playlistId);
    const items: SpotifyTargetPlaylistContentItem[] = [];
    let position = 0;
    let url: string | null =
      `/playlists/${playlistId}/items?market=from_token&additional_types=track,episode&limit=50&fields=next,items(item(id,uri,name,duration_ms,is_local,type,is_playable,restrictions(reason),linked_from(id),artists(id,name),album(id,name),show(id,name),resume_point(fully_played,resume_position_ms)))`;

    while (url) {
      const page: SpotifyPage<PlaylistItem> = await this.request(url);
      for (const wrapper of page.items) {
        const item = wrapper.item;
        if (!item) {
          items.push({ position, uri: null, type: null, removableByUri: false });
          position += 1;
          continue;
        }

        const uri = typeof item.uri === "string" && item.uri ? item.uri : null;
        if (item.type === "track") {
          const playable = readPlayableMusicCandidate(item);
          items.push({
            position,
            uri,
            type: "MUSIC",
            title: item.name,
            subtitle: playable.candidate?.subtitle,
            musicCandidate: playable.candidate,
            originalDurationMs: Math.max(0, item.duration_ms ?? 0),
            removableByUri: Boolean(uri),
          });
        } else if (item.type === "episode") {
          items.push({
            position,
            uri,
            type: "PODCAST",
            title: item.name,
            subtitle: item.show?.name,
            spotifyEpisodeId:
              item.id?.trim() || (uri ? spotifyEpisodeIdFromUri(uri) : null),
            programId: item.show?.id?.trim() || null,
            originalDurationMs: Math.max(0, item.duration_ms ?? 0),
            providerResumePositionMs:
              item.resume_point?.resume_position_ms == null
                ? null
                : Math.max(0, item.resume_point.resume_position_ms),
            providerFullyPlayed: item.resume_point?.fully_played ?? null,
            removableByUri: Boolean(uri),
          });
        } else {
          items.push({
            position,
            uri,
            type: null,
            title: item.name,
            originalDurationMs: Math.max(0, item.duration_ms ?? 0),
            removableByUri: Boolean(uri),
          });
        }
        position += 1;
      }
      url = page.next ? stripBase(page.next) : null;
    }

    const snapshotAfter = await this.getPlaylistSnapshotId(playlistId);
    if (snapshotAfter !== snapshotBefore) {
      throw new Error(
        `Spotify playlist ${playlistId} changed while its target contents were being read`,
      );
    }
    return { snapshotId: snapshotAfter, items };
  }

  async getCurrentUserId(): Promise<string> {
    const me = await this.request<{ id: string }>("/me");
    return me.id;
  }

  /** Creates a private playlist and returns its id. */
  async createPlaylist(name: string, description?: string): Promise<string> {
    const playlist = await this.request<{ id: string }>("/me/playlists", {
      method: "POST",
      body: JSON.stringify({ name, description, public: false }),
    });
    return playlist.id;
  }

  /**
   * Replaces the full contents of a playlist with `uris` (in order). Spotify
   * caps each request at 100 items, so the first call replaces and subsequent
   * calls append.
   */
  async replacePlaylistItems(playlistId: string, uris: string[]): Promise<string | null> {
    const chunks = chunk(uris, 100);
    const first = await this.request<{ snapshot_id?: string }>(
      `/playlists/${playlistId}/items`,
      {
        method: "PUT",
        body: JSON.stringify({ uris: chunks[0] ?? [] }),
      },
    );
    let snapshot = first.snapshot_id ?? null;
    for (const extra of chunks.slice(1)) {
      const result: { snapshot_id?: string } = await this.request<{ snapshot_id?: string }>(
        `/playlists/${playlistId}/items`,
        {
          method: "POST",
          body: JSON.stringify({ uris: extra }),
        },
      );
      snapshot = result.snapshot_id ?? snapshot;
    }
    return snapshot;
  }

  /** Appends only the new deficit items; never reorders existing content. */
  async appendPlaylistItems(playlistId: string, uris: string[]): Promise<string | null> {
    let snapshot: string | null = null;
    for (const values of chunk(uris, 100)) {
      const result: { snapshot_id?: string } = await this.request<{ snapshot_id?: string }>(
        `/playlists/${playlistId}/items`,
        {
          method: "POST",
          body: JSON.stringify({ uris: values }),
        },
      );
      snapshot = result.snapshot_id ?? snapshot;
    }
    return snapshot;
  }

  /**
   * Removes occurrences by URI under Spotify's snapshot contract. This is used
   * only when KEEP_FILLED proved that each URI is unambiguous in the live target.
   */
  async removePlaylistItems(
    playlistId: string,
    uris: string[],
    snapshotId: string,
  ): Promise<string | null> {
    let snapshot: string | null = snapshotId;
    for (const values of chunk([...new Set(uris)], 100)) {
      const result: { snapshot_id?: string } = await this.request<{ snapshot_id?: string }>(
        `/playlists/${playlistId}/items`,
        {
          method: "DELETE",
          body: JSON.stringify({
            items: values.map((uri) => ({ uri })),
            snapshot_id: snapshot,
          }),
        },
      );
      snapshot = result.snapshot_id ?? snapshot;
    }
    return snapshot;
  }
}

// --- Spotify API response shapes (only the fields we use) --------------------

export interface ArtistReleaseResponse {
  id?: string;
  name?: string;
  album_type?: string;
  release_date?: string;
  release_date_precision?: "year" | "month" | "day";
  total_tracks?: number;
  images?: { url?: string; width?: number | null }[];
  artists?: { id?: string; name?: string }[];
}

export interface ReleaseTrackResponse {
  id?: string;
  uri?: string;
  name?: string;
  duration_ms?: number;
  is_playable?: boolean;
  artists?: { id?: string; name?: string }[];
}

export interface AudiobookChapterResponse {
  id?: string;
  name?: string;
  chapter_number?: number;
  duration_ms?: number;
  resume_point?: {
    fully_played?: boolean;
    resume_position_ms?: number;
  } | null;
}

interface SpotifyPage<T> {
  items: T[];
  next: string | null;
}

interface PlaylistSummaryResponse {
  id: string;
  name: string;
  collaborative?: boolean;
  public?: boolean | null;
  owner?: {
    id?: string;
    display_name?: string;
  };
}

interface SavedShowResponse {
  show: {
    id: string;
    name: string;
    publisher?: string;
  } | null;
}

interface PlaylistItem {
  item: PlaylistContentResponse | null;
}

interface PlaylistContentResponse extends EpisodeResponse {
  is_local?: boolean;
  linked_from?: { id?: string | null } | null;
  artists?: Array<{ id?: string | null; name?: string | null }>;
  album?: { id?: string | null; name?: string | null } | null;
}

interface SavedEpisodeResponse {
  episode: EpisodeResponse | null;
}

interface EpisodeResponse {
  id?: string;
  uri: string;
  name: string;
  duration_ms: number;
  type: string;
  is_playable?: boolean;
  restrictions?: { reason?: string | null } | null;
  show?: {
    id?: string;
    name?: string;
  };
  resume_point?: {
    fully_played: boolean;
    resume_position_ms: number;
  } | null;
}

function createPodcastCollector(includePlayed: boolean, fallbackProgramId?: string) {
  const candidates: Candidate[] = [];
  let playbackPositionMissingCount = 0;
  let fullyPlayedSkippedCount = 0;

  return {
    add(episode: EpisodeResponse) {
      if (!episode.uri || !episode.name || episode.type !== "episode") return;
      if (episode.is_playable === false) return;

      const resumePoint = episode.resume_point ?? null;
      if (!resumePoint) playbackPositionMissingCount += 1;

      const fullyPlayed = resumePoint?.fully_played === true;
      if (fullyPlayed && !includePlayed) {
        fullyPlayedSkippedCount += 1;
        return;
      }

      const originalDurationMs = Math.max(0, episode.duration_ms ?? 0);
      const resumePositionMs = clamp(
        resumePoint?.resume_position_ms ?? 0,
        0,
        originalDurationMs,
      );

      // A completed episode explicitly included by the user is a replay, so it
      // consumes its full duration. Partially played episodes consume only the
      // remaining listening time because Spotify resumes them from that point.
      const durationMs = fullyPlayed
        ? originalDurationMs
        : Math.max(0, originalDurationMs - resumePositionMs);

      if (durationMs <= 0) return;

      candidates.push({
        uri: episode.uri,
        type: "PODCAST",
        title: episode.name,
        subtitle: episode.show?.name,
        programId: episode.show?.id ?? fallbackProgramId,
        durationMs,
        originalDurationMs,
        resumePositionMs,
        playbackPositionKnown: Boolean(resumePoint),
      });
    },
    result(): PodcastCandidateBatch {
      return {
        candidates,
        playbackPositionMissingCount,
        fullyPlayedSkippedCount,
      };
    },
  };
}

function stripBase(url: string): string {
  return url.startsWith(API) ? url.slice(API.length) : url;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
