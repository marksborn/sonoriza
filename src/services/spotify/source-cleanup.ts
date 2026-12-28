import { createHash } from "node:crypto";

import {
  MusicSourceCleanupStatus,
  MusicSourceRetentionMode,
  SourceKind,
  SpotifySourceType,
  type Prisma,
} from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { guardedSpotifyPlaylistWrite } from "@/services/audiobooks/guard-direct-spotify-write";

import { canWaitOutRateLimit, spotifyApiErrorFromResponse } from "./errors";
import {
  spotifyTrackIdentityAliases,
  syncRecentlyPlayed,
} from "./recently-played";
import {
  decodeMusicSourceCache,
  patchMusicSourceCacheAfterRemove,
} from "./source-cache";
import { getSpotifyAccessToken } from "./token";
import { resolvePersistedCleanupRecordingEvidence } from "./source-cleanup-recording-runtime";
import type { CleanupRecordingMetadata } from "./source-cleanup-recording";
import { assertSpotifyBackoffInactive } from "./backoff";
import { loadExcludedSpotifyTrackIds } from "@/services/music-preference/track-exclusion";

const API = "https://api.spotify.com/v1";
const MAX_RATE_LIMIT_RETRIES = 1;
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 1;
const RETRY_JITTER_MAX_MS = 250;
const MAX_DELETE_ITEMS = 100;

export class MusicSourceCleanupError extends Error {}
export class MusicSourceCleanupHistoryRequiredError extends MusicSourceCleanupError {}
export class MusicSourceCleanupPermissionError extends MusicSourceCleanupError {}
export class MusicSourceCleanupStaleError extends MusicSourceCleanupError {}

export type PlaylistCleanupOccurrence = {
  uri: string | null;
  aliases: string[];
  isTrack: boolean;
  isLocal: boolean;
  recording?: CleanupRecordingMetadata;
};

export type MusicSourceCleanupPlan = {
  examinedCount: number;
  removableTrackCount: number;
  removalOccurrenceCount: number;
  keptCount: number;
  removableUris: string[];
  /**
   * MUSIC-08 (#319): subset of removableUris that leaves the inbox because the
   * user excluded the track, not because it was played. A played track keeps
   * the played reason even when it is also excluded.
   */
  userExcludedUris: string[];
  planHash: string;
};

export type MusicSourceCleanupPreviewResult = MusicSourceCleanupPlan & {
  previewId: string;
  sourcePlaylistId: string;
  sourceName: string;
  spotifyPlaylistId: string;
  snapshotId: string;
  historyKnownSince: Date | null;
  historyLastSyncAt: Date | null;
  recordingAssessments: Awaited<ReturnType<typeof resolvePersistedCleanupRecordingEvidence>>["assessments"];
};

export type MusicSourceCleanupExecutionResult = {
  runId: string;
  status: MusicSourceCleanupStatus;
  examinedCount: number;
  plannedTrackCount: number;
  plannedOccurrenceCount: number;
  removedTrackCount: number;
  failedTrackCount: number;
  snapshotAfter: string | null;
};

type PlaylistMetadata = {
  name?: string | null;
  snapshot_id?: string | null;
  collaborative?: boolean | null;
  owner?: { id?: string | null } | null;
};

type PlaylistItemsPage = {
  items?: Array<{
    is_local?: boolean | null;
    item?: {
      id?: string | null;
      uri?: string | null;
      type?: string | null;
      linked_from?: { id?: string | null } | null;
      name?: string | null;
      duration_ms?: number | null;
      artists?: Array<{ id?: string | null; name?: string | null }>;
      external_ids?: { isrc?: string | null } | null;
    } | null;
  }>;
  next?: string | null;
  total?: number | null;
};

type StablePlaylistRead = {
  name: string;
  snapshotId: string;
  occurrences: PlaylistCleanupOccurrence[];
};

export function buildMusicSourceCleanupPlan(
  occurrences: PlaylistCleanupOccurrence[],
  playedTrackIds: ReadonlySet<string>,
  /** MUSIC-08 (#319): exact ids excluded by the user ("não tocar mais"). */
  userExcludedTrackIds: ReadonlySet<string> = new Set(),
): MusicSourceCleanupPlan {
  const removableUris = new Set<string>();
  const playedUris = new Set<string>();
  let removalOccurrenceCount = 0;

  for (const occurrence of occurrences) {
    if (
      !occurrence.isTrack ||
      occurrence.isLocal ||
      !occurrence.uri ||
      occurrence.aliases.length === 0
    ) {
      continue;
    }

    const wasPlayed = occurrence.aliases.some((alias) => playedTrackIds.has(alias));
    const userExcluded = occurrence.aliases.some((alias) => userExcludedTrackIds.has(alias));
    if (!wasPlayed && !userExcluded) continue;

    removalOccurrenceCount += 1;
    removableUris.add(occurrence.uri);
    if (wasPlayed) playedUris.add(occurrence.uri);
  }

  const sortedUris = [...removableUris].sort();
  const userExcludedUris = sortedUris.filter((uri) => !playedUris.has(uri));
  const planHash = hashCleanupPlan(sortedUris, removalOccurrenceCount, userExcludedUris);

  return {
    examinedCount: occurrences.length,
    removableTrackCount: sortedUris.length,
    removalOccurrenceCount,
    keptCount: Math.max(0, occurrences.length - removalOccurrenceCount),
    removableUris: sortedUris,
    userExcludedUris,
    planHash,
  };
}

export function buildCachedMusicSourceCleanupPlan(
  candidates: Array<{ uri: string; spotifyTrackId?: string }>,
  playedTrackIds: ReadonlySet<string>,
  userExcludedTrackIds: ReadonlySet<string> = new Set(),
): MusicSourceCleanupPlan {
  return buildMusicSourceCleanupPlan(
    candidates.map((candidate) => ({
      uri: candidate.uri,
      aliases:
        typeof candidate.spotifyTrackId === "string" && candidate.spotifyTrackId
          ? [candidate.spotifyTrackId]
          : [],
      isTrack: true,
      isLocal: false,
    })),
    playedTrackIds,
    userExcludedTrackIds,
  );
}

/**
 * The reason split enters the hash only when an exclusion is present, so a
 * plan made only of played tracks keeps the exact pre-MUSIC-08 hash. Restoring
 * an excluded track between preview and confirmation changes the hash and
 * makes the preview stale: nothing is removed.
 */
export function hashCleanupPlan(
  removableUris: string[],
  removalOccurrenceCount: number,
  userExcludedUris: readonly string[] = [],
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        removableUris: [...removableUris].sort(),
        removalOccurrenceCount,
        ...(userExcludedUris.length > 0
          ? { userExcludedUris: [...userExcludedUris].sort() }
          : {}),
      }),
    )
    .digest("hex");
}

export function classifyPostDeleteDiagnosis(
  plannedUris: string[],
  acceptedDeleteUris: string[],
  removedUris: string[],
  failedUris: string[],
): MusicSourceCleanupStatus {
  const accepted = new Set(acceptedDeleteUris);
  const removed = new Set(removedUris);
  const allDeletesAccepted =
    plannedUris.length > 0 &&
    acceptedDeleteUris.length === plannedUris.length &&
    plannedUris.every((uri) => accepted.has(uri));
  const allRemovalsConfirmed =
    failedUris.length === 0 &&
    removedUris.length === plannedUris.length &&
    plannedUris.every((uri) => removed.has(uri));

  if (allDeletesAccepted && allRemovalsConfirmed) {
    return MusicSourceCleanupStatus.SUCCESS;
  }
  if (removedUris.length > 0) {
    return MusicSourceCleanupStatus.PARTIAL;
  }
  return MusicSourceCleanupStatus.FAILED;
}

/**
 * Creates and persists a dry-run only. Spotify is read, never mutated.
 * The preview includes the exact playlist snapshot and plan hash that a later
 * explicit confirmation must reproduce before any DELETE is sent.
 */
export async function createMusicSourceCleanupPreview(
  userId: string,
  sourcePlaylistId: string,
  now = new Date(),
): Promise<MusicSourceCleanupPreviewResult> {
  const source = await loadManagedMusicSource(userId, sourcePlaylistId);
  if (source.musicRetentionMode !== MusicSourceRetentionMode.REMOVE_AFTER_PLAYED) {
    throw new MusicSourceCleanupError(
      "Esta fonte está configurada para manter todos os itens. Ative o modo inbox antes do preview.",
    );
  }

  const history = await syncRecentlyPlayed(userId, now);
  if (!history.enabled) {
    throw new MusicSourceCleanupHistoryRequiredError(
      "O histórico nativo precisa estar ativo antes da limpeza da fonte.",
    );
  }

  const playlist = await readStablePlaylist(userId, source.spotifyId);
  const evidence = await resolvePersistedCleanupRecordingEvidence(userId, playlist.occurrences, now);

  const plan = buildMusicSourceCleanupPlan(
    playlist.occurrences,
    evidence.playedTrackIds,
    await loadExcludedSpotifyTrackIds(userId),
  );

  const run = await prisma.musicSourceCleanupRun.create({
    data: {
      userId,
      sourcePlaylistId: source.id,
      status: MusicSourceCleanupStatus.PREVIEW,
      snapshotBefore: playlist.snapshotId,
      planHash: plan.planHash,
      examinedCount: plan.examinedCount,
      removableTrackCount: plan.removableTrackCount,
      removalOccurrenceCount: plan.removalOccurrenceCount,
      keptCount: plan.keptCount,
      plannedUris: plan.removableUris as Prisma.InputJsonValue,
      userExcludedUris: plan.userExcludedUris as Prisma.InputJsonValue,
    },
    select: { id: true },
  });

  return {
    ...plan,
    previewId: run.id,
    sourcePlaylistId: source.id,
    sourceName: source.name ?? playlist.name,
    spotifyPlaylistId: source.spotifyId,
    snapshotId: playlist.snapshotId,
    historyKnownSince: history.historyKnownSince,
    historyLastSyncAt: history.lastSyncAt,
    recordingAssessments: evidence.assessments,
  };
}

/**
 * Executes one previously persisted preview. It synchronizes playback history
 * again, rereads the entire source and compares both snapshot and plan hash.
 * Any drift makes the preview stale and zero DELETE requests are sent.
 */
export async function executeMusicSourceCleanupPreview(
  userId: string,
  previewId: string,
  now = new Date(),
): Promise<MusicSourceCleanupExecutionResult> {
  const preview = await prisma.musicSourceCleanupRun.findFirst({
    where: { id: previewId, userId },
    include: { source: true },
  });

  if (!preview || preview.status !== MusicSourceCleanupStatus.PREVIEW) {
    throw new MusicSourceCleanupError("Preview de limpeza inválido ou já consumido.");
  }
  if (
    preview.source.kind !== SourceKind.MUSIC ||
    preview.source.spotifyType !== SpotifySourceType.PLAYLIST ||
    preview.source.musicRetentionMode !== MusicSourceRetentionMode.REMOVE_AFTER_PLAYED
  ) {
    throw new MusicSourceCleanupError("A fonte não está mais habilitada como inbox de música.");
  }

  const plannedUris = parseStringArray(preview.plannedUris);
  const uniquePlannedUris = new Set(plannedUris);
  if (
    plannedUris.length !== uniquePlannedUris.size ||
    preview.removableTrackCount !== plannedUris.length ||
    preview.removalOccurrenceCount < preview.removableTrackCount
  ) {
    throw new MusicSourceCleanupError(
      "O preview de limpeza está inconsistente. Gere um novo preview antes de confirmar.",
    );
  }
  if (
    !preview.source.musicCleanupFirstCompletedAt &&
    (preview.removableTrackCount < 1 ||
      preview.removalOccurrenceCount < 1 ||
      plannedUris.length < 1)
  ) {
    throw new MusicSourceCleanupError(
      "Preview sem faixas removíveis não pode concluir a primeira limpeza.",
    );
  }

  const history = await syncRecentlyPlayed(userId, now);
  if (!history.enabled) {
    throw new MusicSourceCleanupHistoryRequiredError(
      "O histórico nativo precisa permanecer ativo para executar a limpeza.",
    );
  }

  const current = await readStablePlaylist(userId, preview.source.spotifyId);
  const evidence = await resolvePersistedCleanupRecordingEvidence(userId, current.occurrences, now);
  const currentPlan = buildMusicSourceCleanupPlan(
    current.occurrences,
    evidence.playedTrackIds,
    await loadExcludedSpotifyTrackIds(userId),
  );

  if (
    current.snapshotId !== preview.snapshotBefore ||
    currentPlan.planHash !== preview.planHash
  ) {
    await prisma.musicSourceCleanupRun.update({
      where: { id: preview.id },
      data: {
        status: MusicSourceCleanupStatus.STALE,
        finishedAt: now,
        error:
          "A playlist ou o histórico mudou depois do preview; nenhuma remoção foi executada.",
      },
    });
    throw new MusicSourceCleanupStaleError(
      "O preview ficou desatualizado. Gere um novo preview antes de confirmar a limpeza.",
    );
  }

  let snapshotAfter: string | null = current.snapshotId;
  const acceptedDeleteUris: string[] = [];

  if (plannedUris.length > 0) {
    try {
      await assertCleanupWriteStillAuthorized(userId, preview.source.id, preview.source.spotifyId, current.snapshotId, false);
    } catch (error) {
      await prisma.musicSourceCleanupRun.update({ where: { id: preview.id }, data: {
        status: MusicSourceCleanupStatus.STALE, finishedAt: now,
        error: "A autorização, permissão ou snapshot mudou durante a conferência; nenhuma remoção foi executada.",
      } });
      throw error;
    }
  }

  try {
    if (plannedUris.length > 0) {
      const accessToken = await getSpotifyAccessToken(userId);
      for (const uris of chunk(plannedUris, MAX_DELETE_ITEMS)) {
        const path = `/playlists/${preview.source.spotifyId}/items`;
        const result: { snapshot_id?: string | null } = await guardedSpotifyPlaylistWrite<{ snapshot_id?: string | null }>(
          { userId, path, method: "DELETE" },
          () => spotifyRequest(
            accessToken,
            path,
            {
              method: "DELETE",
              body: JSON.stringify({
                items: uris.map((uri) => ({ uri })),
                snapshot_id: snapshotAfter,
              }),
            },
          ),
        );
        acceptedDeleteUris.push(...uris);
        snapshotAfter = result.snapshot_id ?? snapshotAfter;
      }
    }

    const verification = await readStablePlaylist(userId, preview.source.spotifyId);
    snapshotAfter = verification.snapshotId;
    const remainingUris = new Set(
      verification.occurrences
        .map((occurrence) => occurrence.uri)
        .filter((uri): uri is string => Boolean(uri) && plannedUris.includes(uri!)),
    );
    const failedUris = plannedUris.filter((uri) => remainingUris.has(uri));
    const removedUris = plannedUris.filter((uri) => !remainingUris.has(uri));
    const status =
      failedUris.length === 0
        ? MusicSourceCleanupStatus.SUCCESS
        : MusicSourceCleanupStatus.PARTIAL;

    await prisma.$transaction([
      prisma.musicSourceCleanupRun.update({
        where: { id: preview.id },
        data: {
          status,
          snapshotAfter,
          removedUris: removedUris as Prisma.InputJsonValue,
          failedUris: failedUris as Prisma.InputJsonValue,
          finishedAt: new Date(),
          error:
            failedUris.length > 0
              ? `${failedUris.length} item(ns) planejado(s) permaneceram na playlist após a tentativa.`
              : null,
        },
      }),
      prisma.sourcePlaylist.update({
        where: { id: preview.source.id },
        data: {
          musicCleanupLastRunAt: new Date(),
          ...(status === MusicSourceCleanupStatus.SUCCESS &&
          !preview.source.musicCleanupFirstCompletedAt
            ? { musicCleanupFirstCompletedAt: new Date() }
            : {}),
          ...(preview.source.spotifySnapshotId === current.snapshotId && snapshotAfter
            ? (() => {
                const patched = patchMusicSourceCacheAfterRemove(
                  preview.source.cachedCandidates,
                  removedUris,
                );
                return patched
                  ? {
                      spotifySnapshotId: snapshotAfter,
                      cachedCandidates: patched as Prisma.InputJsonValue,
                      cacheUpdatedAt: new Date(),
                    }
                  : { spotifySnapshotId: null, cacheUpdatedAt: null };
              })()
            : { spotifySnapshotId: null, cacheUpdatedAt: null }),
        },
      }),
    ]);

    return {
      runId: preview.id,
      status,
      examinedCount: preview.examinedCount,
      plannedTrackCount: plannedUris.length,
      plannedOccurrenceCount: preview.removalOccurrenceCount,
      removedTrackCount: removedUris.length,
      failedTrackCount: failedUris.length,
      snapshotAfter,
    };
  } catch (error) {
    const diagnosis = await diagnoseAfterFailedDelete(
      userId,
      preview.source.spotifyId,
      plannedUris,
    );
    const status = classifyPostDeleteDiagnosis(
      plannedUris,
      acceptedDeleteUris,
      diagnosis.removedUris,
      diagnosis.failedUris,
    );
    const message = error instanceof Error ? error.message : String(error);
    const finishedAt = new Date();

    await prisma.$transaction([
      prisma.musicSourceCleanupRun.update({
        where: { id: preview.id },
        data: {
          status,
          snapshotAfter: diagnosis.snapshotId,
          removedUris: diagnosis.removedUris as Prisma.InputJsonValue,
          failedUris: diagnosis.failedUris as Prisma.InputJsonValue,
          finishedAt,
          error: status === MusicSourceCleanupStatus.SUCCESS ? null : message,
        },
      }),
      prisma.sourcePlaylist.update({
        where: { id: preview.source.id },
        data: {
          musicCleanupLastRunAt: finishedAt,
          ...(status === MusicSourceCleanupStatus.SUCCESS &&
          !preview.source.musicCleanupFirstCompletedAt
            ? { musicCleanupFirstCompletedAt: finishedAt }
            : {}),
          spotifySnapshotId: null,
          cacheUpdatedAt: null,
        },
      }),
    ]);

    if (status === MusicSourceCleanupStatus.SUCCESS) {
      return {
        runId: preview.id,
        status,
        examinedCount: preview.examinedCount,
        plannedTrackCount: plannedUris.length,
        plannedOccurrenceCount: preview.removalOccurrenceCount,
        removedTrackCount: diagnosis.removedUris.length,
        failedTrackCount: diagnosis.failedUris.length,
        snapshotAfter: diagnosis.snapshotId,
      };
    }

    throw error;
  }
}

/**
 * One guarded cycle for a source whose first cleanup has already been manually
 * completed and whose periodic automation was explicitly enabled.
 */
export async function executeAutomaticMusicSourceCleanup(
  userId: string,
  sourcePlaylistId: string,
  now = new Date(),
): Promise<MusicSourceCleanupExecutionResult> {
  const source = await loadManagedMusicSource(userId, sourcePlaylistId);
  if (
    !source.enabled ||
    source.musicRetentionMode !== MusicSourceRetentionMode.REMOVE_AFTER_PLAYED ||
    !source.musicCleanupAutomationEnabled ||
    !source.musicCleanupFirstCompletedAt
  ) {
    throw new MusicSourceCleanupError(
      "A limpeza periódica não está autorizada para esta fonte.",
    );
  }

  const cachedCandidates = decodeMusicSourceCache(source.cachedCandidates);
  if (!source.spotifySnapshotId || !cachedCandidates) {
    throw new MusicSourceCleanupError(
      "A limpeza automática foi adiada porque a fonte ainda não possui um cache Spotify completo e validado. Uma simulação conclusiva pode reconstruí-lo sem permitir uma varredura destrutiva por quota.",
    );
  }

  const accessToken = await getSpotifyAccessToken(userId);
  const metadata = await readPlaylistMetadata(accessToken, source.spotifyId);
  if (!metadata.snapshot_id || metadata.snapshot_id !== source.spotifySnapshotId) {
    throw new MusicSourceCleanupStaleError(
      "A limpeza automática foi adiada porque a playlist mudou fora do cache conhecido. O Sonoriza não fará uma varredura integral só para a rotina periódica.",
    );
  }

  const history = await syncRecentlyPlayed(userId, now);
  if (!history.enabled) {
    throw new MusicSourceCleanupHistoryRequiredError(
      "O histórico nativo precisa permanecer ativo para executar a limpeza.",
    );
  }

  const me = await spotifyRequest<{ id?: string | null }>(accessToken, "/me");
  const ownerId = metadata.owner?.id ?? null;
  if (!me.id || (ownerId !== me.id && metadata.collaborative !== true)) {
    throw new MusicSourceCleanupPermissionError(
      "A conta conectada não é proprietária nem colaboradora desta playlist.",
    );
  }

  const evidence = await resolvePersistedCleanupRecordingEvidence(userId,
    cachedCandidates.map(candidate => ({
      uri: candidate.uri, aliases: candidate.spotifyTrackId ? [candidate.spotifyTrackId] : [],
      isTrack: true, isLocal: false,
      recording: { title: candidate.title, artistId: candidate.primaryArtistId ?? null,
        artistName: candidate.primaryArtistName ?? candidate.subtitle ?? null,
        durationMs: candidate.durationMs, isrc: null },
    })), now);

  const plan = buildCachedMusicSourceCleanupPlan(
    cachedCandidates,
    evidence.playedTrackIds,
    await loadExcludedSpotifyTrackIds(userId),
  );
  if (plan.removableUris.length > 0) {
    await assertCleanupWriteStillAuthorized(userId, source.id, source.spotifyId, source.spotifySnapshotId, true);
  }
  const startedAt = new Date();
  let snapshotAfter = source.spotifySnapshotId;
  const acceptedDeleteUris: string[] = [];
  let writeError: unknown = null;

  for (const uris of chunk(plan.removableUris, MAX_DELETE_ITEMS)) {
    try {
      const path = `/playlists/${source.spotifyId}/items`;
        const result: { snapshot_id?: string | null } = await guardedSpotifyPlaylistWrite<{ snapshot_id?: string | null }>(
          { userId, path, method: "DELETE" },
          () => spotifyRequest(
            accessToken,
            path,
            {
              method: "DELETE",
              body: JSON.stringify({
                items: uris.map((uri) => ({ uri })),
                snapshot_id: snapshotAfter,
              }),
            },
          ),
        );
      if (!result.snapshot_id) {
        throw new MusicSourceCleanupError(
          "O Spotify aceitou a limpeza sem retornar o novo snapshot da playlist.",
        );
      }
      acceptedDeleteUris.push(...uris);
      snapshotAfter = result.snapshot_id;
    } catch (error) {
      writeError = error;
      break;
    }
  }

  const removedUris = [...acceptedDeleteUris];
  const failedUris = plan.removableUris.filter(
    (uri) => !acceptedDeleteUris.includes(uri),
  );
  const finishedAt = new Date();
  const status = writeError
    ? acceptedDeleteUris.length > 0
      ? MusicSourceCleanupStatus.PARTIAL
      : MusicSourceCleanupStatus.FAILED
    : MusicSourceCleanupStatus.SUCCESS;
  const patchUris = status === MusicSourceCleanupStatus.SUCCESS
    ? plan.removableUris
    : acceptedDeleteUris;
  const patchedCache = writeError
    ? null
    : patchMusicSourceCacheAfterRemove(source.cachedCandidates, patchUris);

  const [automaticRun] = await prisma.$transaction([
    prisma.musicSourceCleanupRun.create({
      data: {
        userId,
        sourcePlaylistId: source.id,
        status,
        snapshotBefore: source.spotifySnapshotId,
        snapshotAfter,
        planHash: plan.planHash,
        examinedCount: plan.examinedCount,
        removableTrackCount: plan.removableTrackCount,
        removalOccurrenceCount: plan.removalOccurrenceCount,
        keptCount: plan.keptCount,
        plannedUris: plan.removableUris as Prisma.InputJsonValue,
        userExcludedUris: plan.userExcludedUris as Prisma.InputJsonValue,
        removedUris: removedUris as Prisma.InputJsonValue,
        failedUris: failedUris as Prisma.InputJsonValue,
        startedAt,
        finishedAt,
        error: writeError
          ? writeError instanceof Error
            ? writeError.message
            : String(writeError)
          : null,
      },
    }),
    prisma.sourcePlaylist.update({
      where: { id: source.id },
      data: {
        musicCleanupLastRunAt: finishedAt,
        ...(writeError
          ? {
              spotifySnapshotId: null,
              cacheUpdatedAt: null,
            }
          : patchedCache && snapshotAfter
            ? {
                spotifySnapshotId: snapshotAfter,
                cachedCandidates: patchedCache as Prisma.InputJsonValue,
                cacheUpdatedAt: finishedAt,
              }
            : {
                spotifySnapshotId: null,
                cacheUpdatedAt: null,
              }),
      },
    }),
  ]);

  if (status === MusicSourceCleanupStatus.FAILED) throw writeError;

  return {
    runId: automaticRun.id,
    status,
    examinedCount: plan.examinedCount,
    plannedTrackCount: plan.removableTrackCount,
    plannedOccurrenceCount: plan.removalOccurrenceCount,
    removedTrackCount: removedUris.length,
    failedTrackCount: failedUris.length,
    snapshotAfter,
  };
}

async function loadManagedMusicSource(userId: string, sourcePlaylistId: string) {
  const source = await prisma.sourcePlaylist.findFirst({
    where: {
      id: sourcePlaylistId,
      userId,
      kind: SourceKind.MUSIC,
      spotifyType: SpotifySourceType.PLAYLIST,
    },
  });
  if (!source) {
    throw new MusicSourceCleanupError("Fonte de música não encontrada.");
  }
  return source;
}

/** Source opt-in and snapshot are checked again AFTER metadata enrichment. */
async function assertCleanupWriteStillAuthorized(
  userId: string, sourceId: string, spotifyId: string, snapshotId: string, automatic: boolean,
) {
  const source = await loadManagedMusicSource(userId, sourceId);
  const policy = await prisma.musicPlaybackPolicy.findUnique({ where: { userId }, select: { enabled: true } });
  if (!policy?.enabled) {
    throw new MusicSourceCleanupHistoryRequiredError("O histórico foi desativado; a limpeza foi interrompida.");
  }
  if (source.spotifyId !== spotifyId || source.musicRetentionMode !== MusicSourceRetentionMode.REMOVE_AFTER_PLAYED ||
      (automatic && (!source.enabled || !source.musicCleanupAutomationEnabled || !source.musicCleanupFirstCompletedAt))) {
    throw new MusicSourceCleanupStaleError("A autorização da fonte mudou; nenhuma remoção foi executada.");
  }
  await assertSpotifyBackoffInactive();
  const token = await getSpotifyAccessToken(userId);
  const [metadata, me] = await Promise.all([
    readPlaylistMetadata(token, spotifyId), spotifyRequest<{ id?: string }>(token, "/me"),
  ]);
  if (metadata.snapshot_id !== snapshotId) {
    throw new MusicSourceCleanupStaleError("A playlist mudou durante a conferência de identidade; nenhuma remoção foi executada.");
  }
  if (!me.id || (metadata.owner?.id !== me.id && metadata.collaborative !== true)) {
    throw new MusicSourceCleanupPermissionError("A permissão da playlist mudou; nenhuma remoção foi executada.");
  }
}

async function readStablePlaylist(
  userId: string,
  playlistId: string,
): Promise<StablePlaylistRead> {
  const accessToken = await getSpotifyAccessToken(userId);
  const [me, before] = await Promise.all([
    spotifyRequest<{ id?: string | null }>(accessToken, "/me"),
    readPlaylistMetadata(accessToken, playlistId),
  ]);

  if (!before.snapshot_id) {
    throw new MusicSourceCleanupError("O Spotify não retornou snapshot da playlist.");
  }
  const ownerId = before.owner?.id ?? null;
  if (!me.id || (ownerId !== me.id && before.collaborative !== true)) {
    throw new MusicSourceCleanupPermissionError(
      "A conta conectada não é proprietária nem colaboradora desta playlist.",
    );
  }

  const occurrences: PlaylistCleanupOccurrence[] = [];
  let path: string | null =
    `/playlists/${playlistId}/items?market=from_token&limit=50&fields=next,total,items(is_local,item(id,uri,type,linked_from(id),name,duration_ms,artists(id,name),external_ids(isrc)))`;

  while (path) {
    const page: PlaylistItemsPage = await spotifyRequest(accessToken, path);
    for (const entry of page.items ?? []) {
      const item = entry.item;
      const isTrack = item?.type === "track";
      occurrences.push({
        uri: typeof item?.uri === "string" && item.uri ? item.uri : null,
        aliases: isTrack
          ? spotifyTrackIdentityAliases({
              id: item?.id,
              uri: item?.uri,
              linked_from: item?.linked_from,
            })
          : [],
        isTrack,
        isLocal: entry.is_local === true,
        recording: { title: item?.name ?? "", artistId: item?.artists?.[0]?.id ?? null,
          artistName: item?.artists?.[0]?.name ?? null, durationMs: item?.duration_ms ?? null,
          isrc: item?.external_ids?.isrc ?? null },
      });
    }
    path = page.next ? stripSpotifyBase(page.next) : null;
  }

  const after = await readPlaylistMetadata(accessToken, playlistId);
  if (!after.snapshot_id || after.snapshot_id !== before.snapshot_id) {
    throw new MusicSourceCleanupStaleError(
      "A playlist mudou enquanto era lida. Gere o preview novamente.",
    );
  }

  return {
    name: after.name ?? before.name ?? "Playlist Spotify",
    snapshotId: after.snapshot_id,
    occurrences,
  };
}

async function readPlaylistMetadata(
  accessToken: string,
  playlistId: string,
): Promise<PlaylistMetadata> {
  return spotifyRequest(
    accessToken,
    `/playlists/${playlistId}?fields=name,snapshot_id,collaborative,owner(id)`,
  );
}

async function diagnoseAfterFailedDelete(
  userId: string,
  playlistId: string,
  plannedUris: string[],
): Promise<{
  snapshotId: string | null;
  removedUris: string[];
  failedUris: string[];
}> {
  try {
    const current = await readStablePlaylist(userId, playlistId);
    const currentUris = new Set(
      current.occurrences
        .map((occurrence) => occurrence.uri)
        .filter((uri): uri is string => Boolean(uri)),
    );
    return {
      snapshotId: current.snapshotId,
      removedUris: plannedUris.filter((uri) => !currentUris.has(uri)),
      failedUris: plannedUris.filter((uri) => currentUris.has(uri)),
    };
  } catch {
    return {
      snapshotId: null,
      removedUris: [],
      failedUris: [...plannedUris],
    };
  }
}

async function spotifyRequest<T>(
  accessToken: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  let retries = 0;

  while (true) {
    await assertSpotifyBackoffInactive();
    const response = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (response.ok) {
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    }

    const error = await spotifyApiErrorFromResponse(response, {
      method,
      operation: method === "DELETE" ? "playlist-write" : "playlist-items",
    });
    if (error.kind === "RATE_LIMITED" && retries < MAX_RATE_LIMIT_RETRIES && canWaitOutRateLimit(error)) {
      retries += 1;
      const waitMs =
        Math.max(
          0,
          error.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS,
        ) * 1000 + Math.floor(Math.random() * (RETRY_JITTER_MAX_MS + 1));
      await sleep(waitMs);
      continue;
    }
    throw error;
  }
}

function parseStringArray(value: Prisma.JsonValue): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function stripSpotifyBase(url: string): string {
  return url.startsWith(API) ? url.slice(API.length) : url;
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
