import type { Prisma, RunStatus, RunTrigger, TargetPlaylist } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import {
  isProviderReadTimeout,
  isSpotifyWriteTimeout,
} from "@/jobs/schedule-retry-policy";
import { processMemorySnapshot, type ProcessMemoryCheckpoint } from "@/services/process-memory";
import { projectAudiobookVirtualChapterPlan } from "@/services/audiobooks/gate-d-shadow-planner";
import { projectManualShowChapterPlan } from "@/services/audiobooks/d10-manual-shadow-plan";
import { singleReadingEnabled } from "@/services/audiobooks/d9-completed-reading-contract";
import {
  audiobookProgressSyncEnabled,
  syncActiveReadingFromSpotify,
} from "@/services/audiobooks/d14-spotify-progress";
import {
  audiobookSequenceStartOffset,
  planPreservingRewrite,
  reserveAudiobookChapterBudget,
  resolveAudiobookPreservingTarget,
  runWithAudiobookPreservingPermit,
  verifyPreservingRewrite,
  type AudiobookPreservingDecision,
} from "@/services/audiobooks/d13-preserving-writer";
import {
  DEFAULT_PODCAST_DURATION_BAND_LIMITS,
  parsePodcastDurationBandLimits,
  type PodcastDurationBand,
} from "@/services/playlist-planner/podcast-duration-bands";
import { parsePersistedPodcastDurationSlots } from "@/services/playlist-planner/podcast-duration-persistence";
import {
  podcast08ProductiveWritesApproved,
  resolvePodcast08ActiveTargetPolicy,
} from "@/services/playlist-planner/podcast-duration-active-gate";
import {
  validatePodcast08EphemeralPreviewRequest,
  validatePodcast08EphemeralPreviewTarget,
  type Podcast08EphemeralPreview,
} from "@/services/playlist-planner/podcast-duration-ephemeral-preview";
import { podcast08UnapprovedRealPilotTargetIds } from "@/services/playlist-planner/podcast-duration-pilot-readiness";
import { mustBlockPodcast08RequestedRealWrite } from "@/services/playlist-planner/podcast-duration-pilot-prewrite";
import {
  evaluatePodcast08FinalSimulationShadow,
  type Podcast08CapturedContext,
} from "@/services/playlist-planner/podcast-duration-simulation-shadow";
import { calendarDurationPlanningBlocks } from "@/services/calendar-duration-strategy";
import {
  checkEventScopesBeforeWrite,
  narrowCalendarToEvent,
  type EventScope,
} from "@/services/calendar-event-regeneration";
import {
  resolveTargetCalendarScope,
  targetCalendarScopesEqual,
} from "@/services/target-calendar-selection";
import {
  computeCalendarDuration,
  type CalendarDurationResult,
} from "@/services/google-calendar";
import {
  parseSequencePattern,
  type Candidate,
  type DurationPlanningBlock,
  type PlanRunResult,
  type RunTarget,
} from "@/services/playlist-planner";
import type { KeepFilledTargetPatch } from "@/services/keep-filled-maintenance";
import {
  applyMusicOrder,
  createMusicOrderSeed,
  playlistOrderHash,
  type MusicOrderEvidence,
  type ReusableMusicOrderEvidence,
} from "@/services/playlist-ordering";
import {
  buildSourceCollectionDiagnosticSummary,
  safeConfiguredSourceLabel,
  type SourceCollectionFailureRecord,
} from "@/services/source-collection-diagnostics";
import {
  attachUnavailableTargetSources,
  resolveTargetSourceScope,
  type TargetSourceScopeResolution,
} from "@/services/target-source-scope";
import {
  LEGACY_GLOBAL_SHARING_POLICY,
  resolveEffectiveSharingPolicy,
  type EffectiveSharingPolicy,
} from "@/services/playlist-planner/target-sharing-shadow";
import {
  findTargetSharingViolations,
  type TargetSharingReservationOwner,
} from "@/services/playlist-planner/target-sharing-runtime";
import {
  guardTargetSharingPostprocess,
} from "@/services/playlist-planner/target-sharing-postprocess-guard";
import {
  isSpotifyApiError,
  SpotifyClient,
  type SpotifyRequestMetrics,
} from "@/services/spotify";
import {
  SpotifyIncrementalReader,
  type IncrementalSpotifySourceConfig,
  type SpotifyIncrementalCandidateSource,
} from "@/services/spotify/incremental-reader";
import {
  checkPodcastCompletionBeforeWrite,
  type EpisodePlaybackResponse,
} from "@/services/spotify/podcast-authoritative-state";
import {
  analyzeAndRecordInferredSkips,
  loadPendingInferredSkips,
  type InferredSkipAnalysisResult,
  type PendingSkipSignal,
  prismaMusicPreferenceSignalStore,
} from "@/services/music-preference";

import {
  applyDiscoveryGate5HForCurrentRun,
  currentDiscoveryRuntimeState,
  recordDiscoveryTargetSharingAbstention,
} from "./discovery-runtime";
import {
  collectIncrementally,
  type IncrementalSourceBatch,
  type IncrementalPlanningRound,
} from "./incremental-planning";
import {
  currentMusicRepeatState,
  mustBlockRealWriteForLastFmFactualCooldown,
  revalidateMusicRepeatBeforeRealWrite,
} from "./music-repeat-runtime";
import { missingKeepFilledPreparation } from "./keep-filled-context-guard";
import { canonicalPreservationMismatch } from "@/services/music-identity/canonical-factual-cooldown";
import { isScheduledCalendarNoop } from "./scheduled-calendar-noop";
import { sequencePrewriteViolations } from "./sequence-prewrite-guard";
import {
  podcastSnippetTargetEvidence,
  resolvePodcastSnippetMode,
  resolvePodcastSnippetPolicy,
} from "@/services/playlist-planner/podcast-snippet";
import { isDegradableSpotifySourceFailure } from "./source-failure-policy";
import { assertPlaybackReserveProductAuthorizationBeforeWrite } from "@/services/playback-reserve-shadow-runtime";

export interface GeneratePlaylistsOptions {
  userId: string;
  trigger: RunTrigger;
  /** When true, plans and records the run but never writes to Spotify. */
  simulate?: boolean;
  /** Day used to resolve calendar-based durations. Defaults to now. */
  date?: Date;
  /** ORDER-01: one-shot seed/hash proof from a current approved simulation. */
  musicOrderSimulationEvidence?: Record<string, ReusableMusicOrderEvidence>;
  /** SCHEDULE-01: optional subset; omitted keeps manual generation behavior unchanged. */
  targetPlaylistIds?: string[];
  /** CALENDAR-05: plan this target for exactly one calendar event. */
  eventScopeByTargetId?: Record<string, EventScope>;
  /** #449: one-shot, in-memory override, only for a scoped simulation. */
  podcast08EphemeralPreview?: Podcast08EphemeralPreview;
  /** #435: invoked immediately after the GenerationRun exists, before long-running work. */
  onGenerationRunCreated?: (runId: string) => void | Promise<void>;
  /** #435 Gate 3C: scheduled callers fence every provider write to the owning attempt. */
  assertGenerationRunStillActive?: (runId: string) => void | Promise<void>;

  /**
   * ONBOARDING-01 Gate 6:
   * explicit disabled targets that may participate
   * only in an explicitly scoped simulation.
   *
   * Never honored for a real run.
   */
  simulationIncludeDisabledTargetIds?: string[];
  /** SCHEDULE-01: canonical valid remote prefix by target. */
  preservedByTargetId?: Record<string, Candidate[]>;
  /** SCHEDULE-01: minimal remote patch proof for KEEP_FILLED targets. */
  keepFilledByTargetId?: Record<string, KeepFilledTargetPatch>;
  /** SCHEDULE-01 audit label per scoped target. */
  scheduledPolicyByTargetId?: Record<string, "KEEP_FILLED" | "REBUILD_DAILY">;
  /** #442 Gate 2: two bounded scheduler memory readings for an isolated KEEP_FILLED target. */
  gate8PreparationMemoryCheckpoints?: readonly [
    ProcessMemoryCheckpoint,
    ProcessMemoryCheckpoint,
  ];
  /**
   * Legacy fail-closed reservation input. Unknown owners are treated as
   * exclusive and remain blocked for backward compatibility.
   */
  reservedUris?: string[];
  /**
   * TARGET-SCOPE-01 Gate 5: live URI owners outside this scoped batch.
   * This allows SHAREABLE + SHAREABLE while preserving symmetric exclusivity.
   */
  externalReservationsByUri?: Record<
    string,
    TargetSharingReservationOwner[]
  >;
  /** Snapshots proving the external reservation set is still current pre-write. */
  reservedTargetSnapshots?: Record<string, string>;
  /** Stable current state captured before a scheduled full rebuild. */
  rebuildByTargetId?: Record<
    string,
    { snapshotBefore: string; currentCount: number; currentDurationMs: number }
  >;
}

export interface GeneratePlaylistsResult {
  runId: string;
  status: RunStatus;
}

export function resolveSimulationDisabledTargetIds(
  input: {
    simulate: boolean;
    targetScope: readonly string[] | null;
    requested:
      | readonly string[]
      | undefined;
  },
): string[] {
  const requested = [
    ...new Set(
      (input.requested ?? [])
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];

  if (requested.length === 0) {
    return [];
  }

  if (!input.simulate) {
    throw new Error(
      "Disabled targets can only be included in simulation.",
    );
  }

  if (!input.targetScope) {
    throw new Error(
      "Disabled simulation targets require an explicit target scope.",
    );
  }

  const scope = new Set(input.targetScope);

  const outsideScope = requested.find(
    (targetId) => !scope.has(targetId),
  );

  if (outsideScope) {
    throw new Error(
      "Disabled simulation target must belong to the explicit target scope.",
    );
  }

  return requested;
}

type LogLine = {
  level: "INFO" | "WARN" | "ERROR";
  message: string;
  data?: unknown;
};

type GenerationCheckpoint =
  | "RUN_CREATED"
  | "CALENDAR_READ_START"
  | "CALENDAR_READ_DONE"
  | "CALENDAR_NO_ELIGIBLE_TARGETS"
  | "SOURCE_READ_START"
  | "SOURCE_READ_DONE"
  | "PLAN_READY"
  | "PREWRITE_START"
  | "PREWRITE_DONE"
  | "PROVIDER_WRITE_START"
  | "PROVIDER_WRITE_DONE"
  | "PERSIST_ITEMS_START"
  | "PERSIST_ITEMS_DONE";

type CheckpointData = Record<string, string | number | boolean | null>;

async function persistGenerationCheckpoint(
  runId: string,
  checkpoint: GenerationCheckpoint,
  data: CheckpointData = {},
): Promise<void> {
  const current = await prisma.generationRun.findUnique({
    where: { id: runId },
    select: { status: true },
  });
  if (!current || current.status !== "RUNNING") {
    throw new Error(
      `GenerationRun ${runId} is no longer RUNNING while entering checkpoint ${checkpoint}`,
    );
  }

  await prisma.generationLog.create({
    data: {
      runId,
      level: "INFO",
      message: `Checkpoint ${checkpoint}`,
      data: {
        checkpoint,
        ...data,
        memory: processMemorySnapshot(),
      } as Prisma.InputJsonValue,
    },
  });
}

async function assertGenerationRunWritable(
  runId: string,
  guard?: (runId: string) => void | Promise<void>,
  productReserveTarget?: Readonly<{ userId: string; targetPlaylistId: string }>,
): Promise<void> {
  const current = await prisma.generationRun.findUnique({
    where: { id: runId },
    select: { status: true },
  });
  if (!current || current.status !== "RUNNING") {
    throw new Error(`GenerationRun ${runId} is no longer RUNNING before provider write`);
  }
  await guard?.(runId);
  // B1.4: consent/link/policy fence before every real Spotify mutation.
  // No effect on legacy pilots or runs without PRODUCT_OPT_IN.
  if (productReserveTarget) {
    await assertPlaybackReserveProductAuthorizationBeforeWrite(productReserveTarget);
  }
}

export type ResolvedTargetDuration = {
  durationMs: number;
  calendar: CalendarDurationResult | null;
  podcastEpisodeMaxDurationMs: number | null;
};

/**
 * End-to-end generation using demand-driven Spotify paging:
 *   1. resolve targets and their duration budgets;
 *   2. create read-only source cursors;
 *   3. read at most one provider page per needed source in each round;
 *   4. replan, requesting another page only for content kinds still short;
 *   5. stop immediately once every target passes quality;
 *   6. only then allow a real Spotify write.
 */
export async function generatePlaylists(
  opts: GeneratePlaylistsOptions,
): Promise<GeneratePlaylistsResult> {
  const { userId, trigger } = opts;
  const simulate =
    opts.simulate ??
    trigger === "SIMULATION";
  const date = opts.date ?? new Date();

  const targetScope =
    opts.targetPlaylistIds
      ? [
          ...new Set(
            opts.targetPlaylistIds.filter(Boolean),
          ),
        ]
      : null;

  if (opts.podcast08EphemeralPreview) {
    validatePodcast08EphemeralPreviewRequest({
      simulate,
      targetScope,
      preview: opts.podcast08EphemeralPreview,
      activeMode: process.env.PODCAST08_ACTIVE_MODE,
    });
  }

  const simulationDisabledTargetIds =
    resolveSimulationDisabledTargetIds({
      simulate,
      targetScope,
      requested:
        opts.simulationIncludeDisabledTargetIds,
    });

  const run =
    await prisma.generationRun.create({
      data: {
        userId,
        trigger,
        simulation: simulate,
        status: "RUNNING",
      },
    });

  const logs: LogLine[] = [];
  const log = (line: LogLine) =>
    logs.push(line);
  const summary: Record<string, unknown> = {
    simulate,
    targetScope,
    scheduledPolicies: opts.scheduledPolicyByTargetId ?? null,
    targets: [] as unknown[],
    qualityPassed: false,
    collectionComplete: false,
    inconclusive: false,
  };

  let writer: SpotifyClient | null = null;
  let reader: SpotifyIncrementalReader | null = null;
  // #435 Gate 3F: set immediately before the first provider mutation can
  // begin. Until then a provider read timeout is safe for the scheduler to
  // retry because nothing has been written to Spotify.
  let providerWriteStarted = false;

  try {
    await persistGenerationCheckpoint(run.id, "RUN_CREATED", {
      trigger,
      simulate,
    });
    // #435 Gate 3E: scheduler lifecycle hooks belong only to the real
    // GenerationRun. Internal simulations must never claim a scheduled attempt.
    if (!simulate) {
      await opts.onGenerationRunCreated?.(run.id);
    }

    // #512: Last.fm factual cooldown is an explicit user eligibility rule.
    // Do not silently downgrade an ACTIVE rule to SHADOW in a productive run.
    // A simulation remains diagnostic; the real run fails before any Spotify
    // read/write and retains a GenerationRun for scheduler and UI evidence.
    const factualCooldown = currentMusicRepeatState()?.lastFmFactualCooldown;
    const canonicalPreservationStale = canonicalPreservationMismatch(currentMusicRepeatState()?.canonicalPreservationEvidence, factualCooldown?.canonical);
    if (mustBlockRealWriteForLastFmFactualCooldown(factualCooldown, simulate) || (!simulate && canonicalPreservationStale)) {
      const status = factualCooldown?.status ?? "UNKNOWN";
      const error =
        "Geração bloqueada antes de alterar o Spotify: a regra de não repetição " +
        `do Last.fm está indisponível ou incompleta (${status}).`;
      summary.inconclusive = true;
      summary.qualityPassed = false;
      summary.inconclusiveReason = "LASTFM_FACTUAL_COOLDOWN_NOT_READY";
      summary.musicRepeatFactualCooldownGate = {
        status: "BLOCKED",
        configuredMode: factualCooldown?.configuredMode ?? null,
        effectiveMode: factualCooldown?.effectiveMode ?? null,
        factualStatus: status,
        providerComplete: factualCooldown?.providerComplete ?? null,
        spotifyWrites: false,
        canonicalStatus: factualCooldown?.canonical?.status ?? "OFF",
        canonicalPreservationStale,
      };
      log({ level: "WARN", message: error });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const sharingPreferenceUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { defaultTargetSharingPolicy: true },
    });
    const globalSharingPolicy =
      sharingPreferenceUser?.defaultTargetSharingPolicy ??
      LEGACY_GLOBAL_SHARING_POLICY;

    const targets = await prisma.targetPlaylist.findMany({
      where: {
        userId,
        ...(targetScope
          ? {
              id: {
                in: targetScope,
              },
            }
          : {}),
        ...(simulationDisabledTargetIds.length > 0
          ? {
              OR: [
                { enabled: true },
                {
                  id: {
                    in:
                      simulationDisabledTargetIds,
                  },
                },
              ],
            }
          : {
              enabled: true,
            }),
      },
      orderBy: { priority: "asc" },
      include: {
        sourceSelections: {
          select: {
            sourcePlaylistId: true,
          },
        },
        calendarSelections: {
          select: {
            calendarSelectionId: true,
            calendarSelection: {
              select: {
                googleCalendarId: true,
                selected: true,
                userId: true,
              },
            },
          },
        },
      },
    });
    if (targetScope && targets.length !== targetScope.length) {
      throw new Error(
        "Um ou mais destinos agendados foram desabilitados ou removidos antes do planejamento.",
      );
    }
    summary.resolvedTargetIds = targets.map((target) => target.id);

    // AUDIOBOOK-02 Gate D: an attached opaque whole-book item cannot safely
    // pass the existing provider replace/append/remove writer. Fail the ENTIRE
    // real batch before collecting sources or writing ANY destination, even if
    // the preview flag is OFF. Never silently apply earlier targets first.
    // A simulation with this overlay is also NOT a CONFIG-04 real-run approval.
    const audiobookOverlays = await prisma.targetAudiobookOverlay.findMany({
      where: { userId, targetPlaylistId: { in: targets.map(target => target.id) } },
      select: {
        userId: true,
        targetPlaylistId: true,
        spotifyPlaylistId: true,
        spotifyAudiobookId: true,
        selectedChapterId: true,
        chapterDurationMs: true,
        providerDurationMs: true,
        manualConsumedMs: true,
        selectionMode: true,
        revision: true,
      },
    });
    const manualNotebookTargets = await prisma.targetAudiobookManualNotebook.findMany({
      where: {
        userId,
        target: {
          spotifyPlaylistId: { in: targets.map(t => t.spotifyPlaylistId).filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ) },
        },
      },
      select: {
        userId: true, targetPlaylistId: true, spotifyShowId: true,
        bookTitle: true, chapterLabel: true, chapterDurationMs: true,
        consumedMs: true, targetDurationMs: true, revision: true,
        evidenceSource: true,
      },
    });
    // D.12: ANY current or archived library association is a durable
    // marker of potentially opaque remote book content. Block the entire
    // batch BEFORE collecting sources, independently of the D.12 UI flag.
    // D.14: refresh the active reading from Spotify's chapter resume_point
    // before the budget is read (simulation and real alike). Never blocks.
    if (audiobookProgressSyncEnabled(process.env)) {
      const runPlaylistIds = targets
        .map((target) => target.spotifyPlaylistId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      let progressClient: SpotifyClient | null = null;
      summary.audiobookProgressSync = await syncActiveReadingFromSpotify({
        userId,
        spotifyPlaylistIds: runPlaylistIds,
        readChapters: async (audiobookId) => {
          progressClient ??= await SpotifyClient.forUser(userId);
          return progressClient.getAudiobookChapters(audiobookId);
        },
      });
    }
    const libraryProtectedRows = await prisma.userAudiobookLibraryTarget.findMany({
      where: { userId,
        spotifyPlaylistId: { in: targets.map(t => t.spotifyPlaylistId).filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        ) },
      },
      select: {
        targetPlaylistId: true,
        spotifyPlaylistId: true,
        reading: { select: { chapterDurationMs: true, consumedMs: true, completedAt: true } },
      },
    });
    // D.13: a library-protected target explicitly allowlisted for the
    // preserving writer is planned around the book instead of blocking the run.
    const archivedPlaylistIds = new Set(
      (libraryProtectedRows.length === 0
        ? []
        : await prisma.userAudiobookCompletedReading.findMany({
            where: {
              userId,
              spotifyPlaylistId: { in: libraryProtectedRows.map((row) => row.spotifyPlaylistId) },
            },
            select: { spotifyPlaylistId: true },
          })
      ).map((row) => row.spotifyPlaylistId),
    );
    const audiobookPreservingByTargetId = new Map<string, AudiobookPreservingDecision>();
    for (const target of targets) {
      const rows = libraryProtectedRows.filter(
        (row) => row.spotifyPlaylistId === target.spotifyPlaylistId,
      );
      if (rows.length === 0) continue;
      const active = rows.find((row) => row.reading.completedAt === null)?.reading ?? null;
      const decision = resolveAudiobookPreservingTarget(process.env, {
        targetPlaylistId: target.id,
        spotifyPlaylistId: target.spotifyPlaylistId,
        updatePolicy: target.updatePolicy,
        libraryProtectedOnly:
          !audiobookOverlays.some((row) => row.targetPlaylistId === target.id) &&
          !manualNotebookTargets.some((row) => row.targetPlaylistId === target.id) &&
          !archivedPlaylistIds.has(target.spotifyPlaylistId ?? ""),
        activeReading: active,
      });
      audiobookPreservingByTargetId.set(target.id, decision);
    }
    if (audiobookPreservingByTargetId.size > 0) {
      summary.audiobookPreservingWriter = {
        gate: "D.13",
        targets: [...audiobookPreservingByTargetId.values()],
      };
    }
    const libraryProtectedTargets = libraryProtectedRows.filter(
      (row) => audiobookPreservingByTargetId.get(row.targetPlaylistId)?.eligible !== true,
    );
    if (!simulate && libraryProtectedTargets.length > 0) {
      const error = "Geração real bloqueada: audiolivro da biblioteca associado " +
        "a playlist Spotify com conteúdo opaco (nenhuma escrita autorizada).";
      summary.audiobookLibraryMultiTargetGate = {
        mode: "REAL_WRITE_BLOCKED",
        targetIds: libraryProtectedTargets.map(row => row.targetPlaylistId),
        approvalEligible: false, spotifyWrites: false, plannerInfluence: false,
      };
      summary.qualityPassed = false;
      log({ level: "ERROR", message: error });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }
    // D.7: the notebook is a conservative indication of possible opaque
    // content. Preserve the original overlay guard below unchanged.
    if (!simulate && manualNotebookTargets.length > 0) {
      const error =
        "Geração real bloqueada antes de escrever: caderno manual de audiolivro " +
        "no destino (conteúdo remoto não verificável).";
      summary.audiobookManualNotebookGate = {
        mode: "REAL_WRITE_BLOCKED",
        targetIds: manualNotebookTargets.map(row => row.targetPlaylistId),
        approvalEligible: false,
        spotifyWrites: false,
        plannerInfluence: false,
      };
      summary.qualityPassed = false;
      log({ level: "ERROR", message: error });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }
    if (!simulate && audiobookOverlays.length > 0) {
      const error =
        "A geração real foi bloqueada antes de qualquer escrita Spotify: " +
        "há um destino com audiolivro protegido e item remoto opaco. " +
        "Use somente prévia; o Gate D não autoriza alterar essa playlist.";
      summary.audiobookGateD = {
        mode: "REAL_WRITE_BLOCKED",
        targetIds: audiobookOverlays.map(overlay => overlay.targetPlaylistId),
        plannerInfluence: false,
        spotifyWrites: false,
        approvalEligible: false,
      };
      summary.qualityPassed = false;
      log({ level: "ERROR", message: error });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    // #460: a manual KEEP_FILLED run without live preservation context must
    // never fall through to replacePlaylistItems(). The same guard prevents an
    // individual simulation from producing a misleading Reserve approval.
    // Scheduled KEEP_FILLED and inline simulations already carry these inputs.
    const unpreparedKeepFilledTargetIds = missingKeepFilledPreparation({
      simulate,
      targetScope,
      targets,
      preservedByTargetId: opts.preservedByTargetId,
      keepFilledByTargetId: opts.keepFilledByTargetId,
      scheduledPolicyByTargetId: opts.scheduledPolicyByTargetId,
      eventScopedTargetIds: Object.keys(opts.eventScopeByTargetId ?? {}),
      rebuildByTargetId: opts.rebuildByTargetId,
    });
    if (unpreparedKeepFilledTargetIds.length > 0) {
      const error =
        "Geração bloqueada sem alterar o Spotify: a manutenção KEEP_FILLED exige leitura do estado atual, snapshot e plano de preservação. A geração individual ainda não prepara esse contexto.";
      summary.keepFilledPreparationGuard = {
        status: "BLOCKED_MISSING_PRESERVATION_CONTEXT",
        targetIds: unpreparedKeepFilledTargetIds,
        spotifyWrites: false,
      };
      log({ level: "ERROR", message: error });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }
    if (opts.podcast08EphemeralPreview && targets.length !== 1) {
      throw new Error("PODCAST-08 preview requires exactly one enabled owned target.");
    }

    // PODCAST-08 Gate 7: fail before any provider reads/writes when a real
    // generation requests ACTIVE or contains any configured non-ANY bands. Gate 5A does not yet
    // have productive approval. Silently falling back to legacy would publish
    // a playlist that contradicts the user's chosen podcast bands.
    // Gate 7B (#365): PODCAST08_PRODUCTIVE_WRITES=APPROVED lets allowlisted
    // ACTIVE targets publish band-aware plans. Everything else stays fail-closed.
    const podcast08WritesApproved = podcast08ProductiveWritesApproved(
      process.env.PODCAST08_PRODUCTIVE_WRITES,
    );
    const podcast08ConfiguredBandTargetIds = targets
      .filter((target) => target.compositionMode === "SEQUENCE")
      .filter((target) => {
        const bands = parsePersistedPodcastDurationSlots(
          target.sequencePattern,
          target.podcastDurationSlotBands,
        );
        return bands?.some((band) => band !== "ANY") === true;
      })
      .map((target) => target.id);
    const unauthorizedPilotTargetIds = podcast08UnapprovedRealPilotTargetIds({
      simulate,
      activeMode: process.env.PODCAST08_ACTIVE_MODE,
      allowlistCsv: process.env.PODCAST08_ACTIVE_TARGET_IDS,
      runTargetIds: targets.map((target) => target.id),
      configuredSpecificBandTargetIds: podcast08ConfiguredBandTargetIds,
      productiveWritesApproved: podcast08WritesApproved,
    });
    if (unauthorizedPilotTargetIds.length > 0) {
      const error =
        "PODCAST-08: geração real bloqueada. Existe um destino com faixa específica ou solicitação ACTIVE, mas o piloto ainda não está autorizado para escrita no Spotify.";
      summary.podcast08PilotPrewriteGuard = {
        gate: 7,
        status: "BLOCKED_REAL_PILOT_NOT_APPROVED",
        targetIds: unauthorizedPilotTargetIds,
        spotifyWrites: false,
      };
      log({level: "ERROR", message: error, data: summary.podcast08PilotPrewriteGuard});
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    // PODCAST-08 Gate 7A: the ACTIVE selector is simulation-only in this PR.
    // A real run explicitly requesting an ACTIVE target MUST fail closed rather
    // than silently publish a legacy order that ignores the saved duration band.
    // This check happens before any source/provider read or Spotify write.
    if (mustBlockPodcast08RequestedRealWrite({
      simulate,
      mode: process.env.PODCAST08_ACTIVE_MODE,
      targetAllowlist: process.env.PODCAST08_ACTIVE_TARGET_IDS,
      runTargetIds: targets.map((target) => target.id),
      productiveWritesApproved: podcast08WritesApproved,
    })) {
      const error =
        "PODCAST-08: execução real bloqueada. O piloto por faixas ainda não foi autorizado para gravação no Spotify.";
      summary.podcast08PrewriteGate = {
        gate: "PODCAST-08-7A",
        status: "BLOCKED_REAL_WRITE_NOT_APPROVED",
        canWriteSpotify: false,
      };
      log({ level: "WARN", message: error });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const queryableCalendars = await prisma.calendarSelection.findMany({
      where: { userId, selected: true },
      select: { googleCalendarId: true, usedForDuration: true },
    });
    const queryableCalendarIds = queryableCalendars.map(
      (calendar) => calendar.googleCalendarId,
    );
    const legacyDurationCalendarIds = queryableCalendars
      .filter((calendar) => calendar.usedForDuration)
      .map((calendar) => calendar.googleCalendarId);

    const runTargets: RunTarget[] = [];
    const skipped: TargetPlaylist[] = [];
    const resolvedDurationByTargetId = new Map<string, ResolvedTargetDuration>();
    const calendarScopeByTargetId = new Map<
      string,
      ReturnType<typeof resolveTargetCalendarScope>
    >();

    await persistGenerationCheckpoint(run.id, "CALENDAR_READ_START", {
      targetCount: targets.length,
    });

    for (const target of targets) {
      let targetCalendarIds = legacyDurationCalendarIds;
      if (target.durationMode === "CALENDAR") {
        const linkedCalendars = target.calendarSelections.map(
          (entry) => entry.calendarSelection,
        );

        if (target.calendarMode === "SELECTED") {
          if (linkedCalendars.length === 0) {
            throw new Error(
              `Target "${target.name}" has SELECTED calendar mode without calendars`,
            );
          }
          const unavailable = linkedCalendars.find(
            (calendar) => calendar.userId !== userId || !calendar.selected,
          );
          if (unavailable) {
            throw new Error(
              `Target "${target.name}" has an unavailable selected calendar`,
            );
          }
        }

        const calendarScope = resolveTargetCalendarScope({
          mode: target.calendarMode,
          selectedGoogleCalendarIds: linkedCalendars.map(
            (calendar) => calendar.googleCalendarId,
          ),
          queryableCalendarIds,
          legacyDurationCalendarIds,
        });

        if (
          calendarScope.mode !== "LEGACY_GLOBAL" &&
          calendarScope.calendarIds.length === 0
        ) {
          throw new Error(
            `Target "${target.name}" resolved an empty ${calendarScope.mode} calendar scope`,
          );
        }

        calendarScopeByTargetId.set(target.id, calendarScope);
        targetCalendarIds = calendarScope.calendarIds;
        log({
          level: "INFO",
          message: `Calendar scope for "${target.name}": ${calendarScope.mode} → ${calendarScope.calendarIds.length} calendar(s)`,
          data: calendarScope,
        });
      }

      const eventScope = opts.eventScopeByTargetId?.[target.id];
      const resolved = await resolveTargetDuration(
        userId,
        target,
        targetCalendarIds,
        date,
        log,
        eventScope,
      );
      resolvedDurationByTargetId.set(target.id, resolved);

      const durationBlocks = calendarDurationPlanningBlocks(
        target.calendarDurationStrategy,
        resolved.calendar,
      );

      if (target.durationMode === "CALENDAR" && resolved.durationMs <= 0) {
        // CALENDAR-05: a cancelled/moved event never clears the playlist.
        if (target.emptyCalendarBehavior === "CLEAR" && !eventScope) {
          log({
            level: "INFO",
            message: `Target "${target.name}" has no eligible calendar events → will be cleared`,
          });
          runTargets.push(toRunTarget(target, 0, null, durationBlocks));
        } else {
          log({
            level: "INFO",
            message: `Target "${target.name}" has no eligible calendar events → ${target.emptyCalendarBehavior} (untouched)`,
          });
          skipped.push(target);
        }
        continue;
      }

      runTargets.push(
        toRunTarget(
          target,
          resolved.durationMs,
          resolved.podcastEpisodeMaxDurationMs,
          durationBlocks,
        ),
      );
    }

    // D.13: the current chapter's remaining virtual duration is reserved
    // before planning, in simulations and real runs alike (same plan).
    // The book plays first, so in a SEQUENCE with podcasts it occupies the
    // first PODCAST slot and the plan continues from the next slot.
    const audiobookSequenceOffsetByTargetId = new Map<string, number>();
    for (const runTarget of runTargets) {
      const decision = audiobookPreservingByTargetId.get(runTarget.targetPlaylistId);
      if (!decision?.eligible) continue;
      reserveAudiobookChapterBudget(runTarget, decision.reservedMs);
      const offset = audiobookSequenceStartOffset(runTarget.rules);
      if (offset > 0) {
        runTarget.sequenceStartOffset = offset;
        audiobookSequenceOffsetByTargetId.set(runTarget.targetPlaylistId, offset);
      }
    }
    if (audiobookSequenceOffsetByTargetId.size > 0) {
      summary.audiobookSequenceSlot = Object.fromEntries(audiobookSequenceOffsetByTargetId);
    }

    // PODCAST-SNIPPET (#559): OFF (default) leaves every target on the legacy
    // planner; the stored checkbox only takes effect under ACTIVE. The same
    // policy applies to SIMULATION, MANUAL and SCHEDULED runs.
    const podcastSnippetMode = resolvePodcastSnippetMode(process.env.PODCAST_SNIPPET_MODE);
    const allowPodcastSnippetsByTargetId = new Map(
      targets.map((target) => [target.id, target.allowPodcastSnippets === true]),
    );
    for (const runTarget of runTargets) {
      const policy = resolvePodcastSnippetPolicy({
        mode: podcastSnippetMode,
        allowPodcastSnippets: allowPodcastSnippetsByTargetId.get(runTarget.targetPlaylistId),
      });
      if (policy) runTarget.podcastSnippetPolicy = policy;
    }

    await persistGenerationCheckpoint(run.id, "CALENDAR_READ_DONE", {
      targetCount: targets.length,
      activeTargetCount: runTargets.length,
      skippedTargetCount: skipped.length,
    });

    summary.calendarScopes = Object.fromEntries(
      [...calendarScopeByTargetId.entries()].map(([targetId, scope]) => [
        targetId,
        scope,
      ]),
    );

    // #442: a real, explicitly scoped scheduled run whose only destination
    // was skipped due to CALENDAR + KEEP/SKIP has nothing to plan or write.
    // Do not initialize Spotify sources or run the planner/shadow stages.
    // Preserve the #453 skip evidence so the scheduler maps SUCCESS to NOOP.
    if (isScheduledCalendarNoop({
      trigger,
      simulate,
      requestedTargetIds: targetScope,
      resolvedTargetIds: targets.map((target) => target.id),
      activeTargetIds: runTargets.map((target) => target.targetPlaylistId),
      calendarSkippedTargetIds: skipped.map((target) => target.id),
    })) {
      summary.skipped = skipped.map((target) => target.name);
      summary.calendarSkippedTargets = skipped.map((target) => ({
        targetPlaylistId: target.id,
        reason:
          target.emptyCalendarBehavior === "KEEP"
            ? "CALENDAR_EMPTY_KEEP"
            : "CALENDAR_EMPTY_SKIP",
      }));
      summary.noEligibleScheduledTargets = {
        reason: "CALENDAR_EMPTY_KEEP_OR_SKIP",
        sourceCollectionSkipped: true,
        spotifyWrites: false,
      };
      log({
        level: "INFO",
        message:
          "Scheduled calendar target intentionally left untouched; " +
          "source collection and planning skipped.",
      });
      await persistGenerationCheckpoint(run.id, "CALENDAR_NO_ELIGIBLE_TARGETS", {
        skippedTargetCount: skipped.length,
      });
      await finalizeRun(run.id, "SUCCESS", logs, summary);
      return { runId: run.id, status: "SUCCESS" };
    }

    const configuredSources = await prisma.sourcePlaylist.findMany({
      where: { userId },
    });

    const globallyEnabledSources = configuredSources.filter(
      (source) => source.enabled,
    ) as IncrementalSpotifySourceConfig[];

    const targetSourceScopeResolutions = new Map<
      string,
      TargetSourceScopeResolution
    >();

    for (const target of targets) {
      const resolution = resolveTargetSourceScope({
        targetPlaylistId: target.id,
        targetName: target.name,
        sourceScopeMode: target.sourceScopeMode,
        selectedSourceIds: target.sourceSelections.map(
          (selection) => selection.sourcePlaylistId,
        ),
        sources: configuredSources.map((source) => ({
          id: source.id,
          enabled: source.enabled,
        })),
      });

      targetSourceScopeResolutions.set(target.id, resolution);

      log({
        level: resolution.ignoredDisabledSourceIds.length > 0 ? "WARN" : "INFO",
        message:
          `TARGET-SCOPE-01 runtime for "${target.name}": ` +
          `${resolution.sourceScopeMode} → ` +
          `${resolution.effectiveSourceIds.length} effective source(s)`,
        data: resolution,
      });
    }

    if (opts.podcast08EphemeralPreview) {
      const preview = opts.podcast08EphemeralPreview;
      const runTarget = runTargets.find(target => target.targetPlaylistId === preview.targetPlaylistId);
      const persistedTarget = targets.find(target => target.id === preview.targetPlaylistId);
      if (!runTarget || !persistedTarget) {
        throw new Error("PODCAST-08 preview target cannot be planned in the current calendar scope.");
      }
      validatePodcast08EphemeralPreviewTarget({
        preview,
        targetId: persistedTarget.id,
        compositionMode: runTarget.rules.compositionMode,
        sequencePattern: runTarget.rules.sequencePattern,
        hasDurationBlocks: Boolean(runTarget.durationBlocks),
        enabled: persistedTarget.enabled,
      });
      summary.podcast08EphemeralPreview = {
        gate: "449",
        mode: "EPHEMERAL_SHADOW_ONLY",
        targetPlaylistId: preview.targetPlaylistId,
        bands: [...preview.bands],
        persisted: false,
        spotifyWrites: false,
        realRunApprovalEligible: false,
      };
    }

    const activeTargetIds = new Set(
      runTargets.map((target) => target.targetPlaylistId),
    );

    const sourceIdsByTargetId = new Map<string, ReadonlySet<string>>();
    for (const [targetId, resolution] of targetSourceScopeResolutions) {
      if (!activeTargetIds.has(targetId)) continue;
      sourceIdsByTargetId.set(targetId, new Set(resolution.effectiveSourceIds));
    }

    const sharingPolicyByTargetId = new Map<string, EffectiveSharingPolicy>();
    const sharingPolicyTargets: Array<Record<string, unknown>> = [];

    for (const target of targets) {
      if (!activeTargetIds.has(target.id)) continue;

      const effectiveSharingPolicy = resolveEffectiveSharingPolicy(
        target.sharingPolicy,
        globalSharingPolicy,
      );

      sharingPolicyByTargetId.set(target.id, effectiveSharingPolicy);

      sharingPolicyTargets.push({
        targetPlaylistId: target.id,
        targetName: target.name,
        persistedPolicy: target.sharingPolicy,
        effectiveSharingPolicy,
      });

      log({
        level: "INFO",
        message:
          `TARGET-SCOPE-01 sharing runtime for "${target.name}": ` +
          `${target.sharingPolicy} → ${effectiveSharingPolicy}; ` +
          "planner influence=true",
        data: {
          gate: 5,
          mode: "ACTIVE",
          plannerInfluence: true,
          persistedPolicy: target.sharingPolicy,
          effectiveSharingPolicy,
        },
      });
    }

    summary.targetSharingRuntime = {
      gate: 5,
      mode: "ACTIVE",
      plannerInfluence: true,
      simulation: simulate,
      globalPolicy: globalSharingPolicy,
      targets: sharingPolicyTargets,
      planner: null,
    };

    const externalReservationsByUri = new Map<
      string,
      TargetSharingReservationOwner[]
    >(
      Object.entries(opts.externalReservationsByUri ?? {}),
    );

    const requiredSourceIds = new Set(
      [...sourceIdsByTargetId.values()].flatMap((ids) => [...ids]),
    );

    const sources = globallyEnabledSources.filter((source) =>
      requiredSourceIds.has(source.id),
    );

    summary.targetSourceScopeRuntime = {
      gate: 3,
      mode: "ACTIVE",
      plannerInfluence: true,
      simulation: simulate,
      globallyEnabledSourceCount: globallyEnabledSources.length,
      runtimeSourceCount: sources.length,
      targets: [...targetSourceScopeResolutions.values()].map((resolution) => ({
        ...resolution,
        plannerInfluence: activeTargetIds.has(resolution.targetPlaylistId),
      })),
    };

    const authoritativePodcastProgramIds = new Set(
      sources
        .filter((source) => source.spotifyType === "SHOW")
        .map((source) => source.spotifyId),
    );

    await persistGenerationCheckpoint(run.id, "SOURCE_READ_START", {
      sourceCount: sources.length,
    });

    reader = await SpotifyIncrementalReader.forUser(userId, {
      authoritativePodcastProgramIds,
    });
    const sourceCursors: SpotifyIncrementalCandidateSource[] = [];
    const setupFailures: SourceCollectionFailureRecord[] = [];

    for (const source of sources) {
      try {
        sourceCursors.push(await reader.createSource(source));
      } catch (error) {
        setupFailures.push(sourceFailureFromConfig(source, error));
      }
    }

    if (setupFailures.length > 0) {
      const unavailableSourceIds = new Set(
        setupFailures.map((failure) => failure.sourceId),
      );
      summary.targetSourceScopeRuntime = {
        gate: 3,
        mode: "ACTIVE",
        plannerInfluence: true,
        simulation: simulate,
        targets: [...targetSourceScopeResolutions.values()].map((resolution) =>
          attachUnavailableTargetSources(resolution, unavailableSourceIds),
        ),
      };

      const spotifyMetrics = reader.getRequestMetrics();
      const sourceCollection = buildSourceCollectionDiagnosticSummary({
        sources,
        attemptedSourceIds: new Set(setupFailures.map((failure) => failure.sourceId)),
        readSourceIds: new Set(),
        failures: setupFailures,
        sourceReads: spotifyMetrics.sourceReads,
      });

      summary.collectionComplete = false;
      summary.inconclusive = true;
      summary.inconclusiveReason = collectionFailureReason(setupFailures);
      summary.qualityPassed = false;
      summary.qualityFailures = [];
      summary.sourceCollection = {
        ...sourceCollection,
        exhaustedSourceCount: 0,
        stoppedEarly: false,
        planningRounds: 0,
      };
      summary.spotifyApi = spotifyMetrics;

      if (summary.inconclusiveReason === "PROVIDER_TIMEOUT") {
        summary.retryableBeforeWrite = true;
      }
      const error = collectionFailureMessage(setupFailures, simulate);
      log({ level: "WARN", message: error, data: summary.sourceCollection });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const music05TargetIds = runTargets.map((target) => target.targetPlaylistId);
    let music05Analysis: InferredSkipAnalysisResult | null = null;
    let pendingInferredSkipsByTargetId = new Map<string, PendingSkipSignal[]>();
    let music05Error: string | null = null;
    try {
      if (!simulate) {
        music05Analysis = await analyzeAndRecordInferredSkips(
          userId,
          music05TargetIds,
          { now: date },
        );
      }
      pendingInferredSkipsByTargetId = await loadPendingInferredSkips(
        userId,
        music05TargetIds,
      );
    } catch (error) {
      music05Error = errorMessage(error);
      log({
        level: "WARN",
        message: `MUSIC-05 inferred-skip analysis skipped: ${music05Error}`,
      });
    }

    const blockedMusicTrackIdsByTargetId = new Map<string, ReadonlySet<string>>();
    for (const [targetId, signals] of pendingInferredSkipsByTargetId) {
      if (signals.length === 0) continue;
      blockedMusicTrackIdsByTargetId.set(
        targetId,
        new Set(signals.map((signal) => signal.spotifyTrackId)),
      );
    }

    // PODCAST-08 Gate 5: allowlisted, per-target ACTIVE selector is testable
    // exclusively inside SIMULATION in this PR. Real Spotify writes remain
    // hard-disabled regardless of any environment switch until Gate 7 reviews
    // live prewrite configuration/fingerprint and authorizes the pilot.
    const podcast08ActiveDecisions = new Map<string, {
      targetPlaylistId: string;
      status: "ACTIVE" | "ABSTAIN_UNSAFE_CONTEXT";
      fallbackCount: number;
    }>();
    const podcast08ActiveConfig: Array<{
      targetPlaylistId: string;
      status: string;
    }> = [];
    if (process.env.PODCAST08_ACTIVE_MODE === "ACTIVE") {
      const activeSettings = await prisma.podcastDurationBandSettings.findUnique({
        where: { userId },
        select: { shortMaxMinutes: true, mediumMaxMinutes: true },
      });
      const globalLimits = activeSettings ?? DEFAULT_PODCAST_DURATION_BAND_LIMITS;
      const persistedById = new Map(targets.map((target) => [target.id, target]));
      for (const runTarget of runTargets) {
        const originalTarget = persistedById.get(runTarget.targetPlaylistId);
        if (!originalTarget) continue;
        const decision = resolvePodcast08ActiveTargetPolicy({
          mode: process.env.PODCAST08_ACTIVE_MODE,
          targetAllowlist: process.env.PODCAST08_ACTIVE_TARGET_IDS,
          productiveWritesApproved: podcast08WritesApproved,
          simulate,
          targetId: runTarget.targetPlaylistId,
          compositionMode: runTarget.rules.compositionMode,
          sequencePattern: runTarget.rules.sequencePattern,
          rawBands: originalTarget.podcastDurationSlotBands,
          limits: globalLimits,
          hasDurationBlocks: Boolean(runTarget.durationBlocks),
        });
        podcast08ActiveConfig.push({
          targetPlaylistId: runTarget.targetPlaylistId,
          status: decision.status,
        });
        if (decision.policy) runTarget.podcast08ActivePolicy = decision.policy;
      }
      summary.podcast08ActiveGate = {
        gate: 5,
        mode: "ACTIVE_REQUESTED",
        simulate,
        spotifyWritesEnabled: !simulate && podcast08WritesApproved,
        targets: podcast08ActiveConfig,
      };
    }

    // PODCAST-08 Gate 4: opt-in, simulation-only context capture. Pure shadow
    // calculation happens ONCE after the final incremental plan is available;
    // ordinary runs (especially the 06:00 scheduled Carro run) pay no cost.
    const podcast08ShadowEnabled =
      simulate && (process.env.PODCAST08_SHADOW_MODE === "SHADOW" ||
        Boolean(opts.podcast08EphemeralPreview));
    const podcast08BandsByTargetId = new Map<string, readonly PodcastDurationBand[]>();
    if (opts.podcast08EphemeralPreview) {
      podcast08BandsByTargetId.set(
        opts.podcast08EphemeralPreview.targetPlaylistId,
        opts.podcast08EphemeralPreview.bands,
      );
    } else if (podcast08ShadowEnabled) {
      for (const target of targets) {
        if (target.compositionMode !== "SEQUENCE") continue;
        const bands = parsePersistedPodcastDurationSlots(
          target.sequencePattern, target.podcastDurationSlotBands,
        );
        if (bands?.some((band) => band !== "ANY")) {
          podcast08BandsByTargetId.set(target.id, bands);
        }
      }
    }
    const podcast08Contexts = new Map<string, Podcast08CapturedContext>();

    let musicUnavailableSkippedCount = 0;
    let genericPodcastSuppressedCount = 0;
    // #365/#530: listing resume_point is often missing, so a planned episode
    // may already be COMPLETED. Re-read the planned episodes, persist the
    // canonical state and replan without them. Runs in simulations too, so the
    // approved simulation and the real run converge on the same plan.
    const podcastCompletionReplan = {
      checks: 0,
      replans: 0,
      completedEpisodeUris: [] as string[],
      readFailures: 0,
    };
    // Instrumented client so these reads show up in their own run metrics.
    let podcastStateClient: SpotifyClient | null = null;
    // Quota: each replan pass re-checks the whole plan, but an episode read
    // earlier in this run is reused; only newly planned episodes cost a GET.
    // The final pre-write gate below still re-reads everything authoritatively.
    const podcastStateReadCache = new Map<string, Promise<EpisodePlaybackResponse>>();
    const findCompletedPlannedPodcasts = async (
      candidatePlan: PlanRunResult,
    ): Promise<ReadonlySet<string>> => {
      try {
        podcastCompletionReplan.checks += 1;
        podcastStateClient ??= await SpotifyClient.forUser(userId);
        const client = podcastStateClient;
        const check = await checkPodcastCompletionBeforeWrite(
          userId,
          candidatePlan.targets.map((planned) => ({
            targetPlaylistId: planned.targetPlaylistId,
            targetName: planned.name,
            items: planned.result.items,
          })),
          new Date(),
          {
            episodeReader: (episodeId) => {
              let pending = podcastStateReadCache.get(episodeId);
              if (!pending) {
                pending = client.getEpisodePlaybackState(episodeId);
                podcastStateReadCache.set(episodeId, pending);
                // A failed read must be retried by the next pass, not cached.
                pending.catch(() => podcastStateReadCache.delete(episodeId));
              }
              return pending;
            },
          },
        );
        const completed = new Set(
          check.violations
            .filter((violation) => violation.reason === "COMPLETED_NO_REPLAY")
            .map((violation) => violation.uri),
        );
        if (completed.size > 0) {
          podcastCompletionReplan.replans += 1;
          podcastCompletionReplan.completedEpisodeUris.push(...completed);
        }
        return completed;
      } catch {
        // Unavailable provider: keep the plan; the final pre-write gate of a
        // real run still fails closed on any unverified episode.
        podcastCompletionReplan.readFailures += 1;
        return new Set();
      }
    };

    const incremental = await collectIncrementally({
      findCompletedPlannedPodcasts,
      sources: sourceCursors,
      targets: runTargets,
      sourceIdsByTargetId,
      sharingPolicyByTargetId,
      externalReservationsByUri,
      preservedByTargetId: new Map(Object.entries(opts.preservedByTargetId ?? {})),
      blockedMusicTrackIdsByTargetId,
      initialReserved: opts.reservedUris ?? [],
      ...(podcast08ActiveConfig.length > 0
        ? {
            onPodcast08ActiveDecision: (entry: {
              targetPlaylistId: string;
              status: "ACTIVE" | "ABSTAIN_UNSAFE_CONTEXT";
              fallbackCount: number;
            }) => {
              podcast08ActiveDecisions.set(entry.targetPlaylistId, entry);
            },
          }
        : {}),
      ...(podcast08BandsByTargetId.size > 0
        ? {
            onPodcast08SingleBlockContext: (entry: {
              targetPlaylistId: string;
              input: Podcast08CapturedContext["input"];
            }) => {
              if (podcast08BandsByTargetId.has(entry.targetPlaylistId)) {
                podcast08Contexts.set(entry.targetPlaylistId, {
                  input: entry.input,
                });
              }
            },
          }
        : {}),
      recoverSourceFailure: (_source, error) =>
        isDegradableSpotifySourceFailure(error),
      onBatch(source, batch) {
        musicUnavailableSkippedCount += batch.unavailableMusicSkippedCount ?? 0;
        genericPodcastSuppressedCount += batch.genericPodcastSuppressedCount ?? 0;
        logIncrementalBatch(source, batch, log);
      },
      onRound(round) {
        logIncrementalRound(round, log);
      },
    });

    await persistGenerationCheckpoint(run.id, "SOURCE_READ_DONE", {
      sourceCount: sources.length,
      planningRounds: incremental.rounds,
    });

    summary.targetSharingRuntime = {
      gate: 5,
      mode: "ACTIVE",
      plannerInfluence: true,
      simulation: simulate,
      globalPolicy: globalSharingPolicy,
      targets: sharingPolicyTargets,
      planner: incremental.plan.targetSharingRuntime ?? null,
      gate4Comparison: incremental.plan.targetSharingShadow ?? null,
    };

    const readFailure = incremental.failure
      ? sourceFailureFromCursor(
          incremental.failure.source as SpotifyIncrementalCandidateSource,
          incremental.failure.error,
        )
      : null;
    const degradedFailures = incremental.degradedFailures.map((failure) =>
      sourceFailureFromCursor(
        failure.source as SpotifyIncrementalCandidateSource,
        failure.error,
      ),
    );
    const failures = [
      ...degradedFailures,
      ...(readFailure ? [readFailure] : []),
    ];

    const unavailableSourceIds = new Set(
      failures.map((failure) => failure.sourceId),
    );
    summary.targetSourceScopeRuntime = {
      gate: 3,
      mode: "ACTIVE",
      plannerInfluence: true,
      simulation: simulate,
      targets: [...targetSourceScopeResolutions.values()].map((resolution) =>
        attachUnavailableTargetSources(resolution, unavailableSourceIds),
      ),
    };

    const exhaustedSourceCount = sourceCursors.filter((source) => source.done).length;
    const spotifyMetrics = reader.getRequestMetrics();
    const sourceCollection = buildSourceCollectionDiagnosticSummary({
      sources,
      attemptedSourceIds: incremental.attemptedSourceIds,
      readSourceIds: incremental.readSourceIds,
      failures,
      sourceReads: spotifyMetrics.sourceReads,
    });

    summary.collectionComplete = failures.length === 0;
    summary.sourceCollection = {
      ...sourceCollection,
      exhaustedSourceCount,
      degradedSourceCount: degradedFailures.length,
      stoppedEarly: incremental.stoppedEarly,
      planningRounds: incremental.rounds,
    };
    summary.incrementalCollection = {
      pageSize: 50,
      planningRounds: incremental.rounds,
      stoppedEarly: incremental.stoppedEarly,
      musicCandidatesRead: incremental.pools.music.length,
      podcastCandidatesRead: incremental.pools.podcasts.length,
    };
    summary.spotifyApi = spotifyMetrics;
    summary.musicUnavailableSkippedCount = musicUnavailableSkippedCount;
    summary.genericPodcastSuppressedCount = genericPodcastSuppressedCount;

    if (degradedFailures.length > 0) {
      log({
        level: "WARN",
        message:
          `Continuing with ${degradedFailures.length} source(s) degraded by isolated Spotify HTTP 502/404; ` +
          "all candidates previously read from those sources were discarded.",
        data: degradedFailures,
      });
    }

    if (readFailure) {
      summary.inconclusive = true;
      summary.inconclusiveReason = collectionFailureReason(failures);
      summary.qualityPassed = false;
      summary.qualityFailures = [];
      const error = collectionFailureMessage(failures, simulate);
      log({ level: "WARN", message: error, data: summary.sourceCollection });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    // AUDIOBOOK-02 Gate D: simulate a counterfactual for only supported
    // single-block destinations, using already collected target-scoped pools.
    // Never alter incremental.plan, provider items, sharing state or approval.
    // No extra provider call; remote opaque audiobook presence is NOT proven.
    const audiobookGateDShadow = simulate &&
      process.env.AUDIOBOOK02_PLANNER_MODE === "SHADOW";
    const audiobookGateDTargets = audiobookGateDShadow
      ? audiobookOverlays.map(overlay => {
          const target = targets.find(value => value.id === overlay.targetPlaylistId);
          const runTarget = runTargets.find(value =>
            value.targetPlaylistId === overlay.targetPlaylistId);
          if (!target || !runTarget || runTarget.durationBlocks?.length) {
            return {
              status: "ABSTAIN",
              reason: "TARGET_MISSING_OR_MULTI_BLOCK",
              targetPlaylistId: overlay.targetPlaylistId,
              plannerInfluence: false,
              spotifyWrites: false,
              approvalEligible: false,
            };
          }
          return {
            ...projectAudiobookVirtualChapterPlan({
              userId,
              target: {
                id: target.id,
                userId: target.userId,
                spotifyPlaylistId: target.spotifyPlaylistId,
                durationMode: target.durationMode,
                fixedDurationSeconds: target.fixedDurationSeconds,
                updatePolicy: target.updatePolicy,
              },
              overlay,
              rules: runTarget.rules,
              pools: incremental.pools,
              effectiveSourceIds: sourceIdsByTargetId.get(target.id) ?? new Set(),
              blockedSpotifyMusicTrackIds: blockedMusicTrackIdsByTargetId.get(target.id),
            }),
            targetPlaylistId: overlay.targetPlaylistId,
          };
        })
      : [];
    // D.10: real target-scoped candidates, but an isolated counterfactual.
    // No change to incremental.plan, GenerationItem, source reservations or
    // Spotify writer. Already-protected targets keep the REAL_WRITE_BLOCKED
    // admission above regardless of these flags.
    const manualShowShadow = simulate &&
      singleReadingEnabled(process.env) &&
      process.env.AUDIOBOOK02_MANUAL_PLANNER_MODE === "SHADOW";
    if (manualShowShadow) {
      // A scoped target query cannot establish single-book exclusivity:
      // check the owner's ENTIRE set, including unrelated playlists.
      const activeManualBooksForOwner =
        await prisma.targetAudiobookManualNotebook.count({ where: { userId } });
      const manualProjections = manualNotebookTargets.map(notebook => {
        const target = targets.find(t => t.id === notebook.targetPlaylistId);
        const runTarget = runTargets.find(t =>
          t.targetPlaylistId === notebook.targetPlaylistId);
        if (!target || !runTarget) {
          return { status: "ABSTAIN" as const,
            reason: "TARGET_MISSING_OR_SKIPPED",
            plannerInfluence: false as const,
            spotifyWrites: false as const,
            approvalEligible: false as const };
        }
        return projectManualShowChapterPlan({
          userId,
          notebook,
          target: {
            id: target.id, userId: target.userId,
            spotifyPlaylistId: target.spotifyPlaylistId,
            durationMode: target.durationMode,
            fixedDurationSeconds: target.fixedDurationSeconds,
            updatePolicy: target.updatePolicy,
          },
          rules: runTarget.rules,
          pools: incremental.pools,
          effectiveSourceIds: sourceIdsByTargetId.get(target.id) ?? new Set(),
          blockedSpotifyMusicTrackIds: blockedMusicTrackIdsByTargetId.get(target.id),
          hasDurationBlocks: Boolean(runTarget.durationBlocks?.length),
          hasOtherActiveNotebook: activeManualBooksForOwner !== 1,
        });
      });
      summary.audiobookD10ManualShadow = {
        mode: "SIMULATION_ONLY",
        unverifiedShow: true,
        plannerInfluence: false,
        spotifyWrites: false,
        approvalEligible: false,
        targetCount: manualNotebookTargets.length,
        projections: manualProjections,
      };
    }
    const audiobookGateDApprovalBlocked = simulate &&
      (audiobookOverlays.length > 0 || manualNotebookTargets.length > 0);
    if (audiobookGateDShadow) {
      summary.audiobookGateD = {
        mode: "SHADOW",
        plannerInfluence: false,
        spotifyWrites: false,
        approvalEligible: false,
        simulationOnly: true,
        overlayCount: audiobookOverlays.length,
        targets: audiobookGateDTargets,
      };
    }

    let plan = incremental.plan;
    if (podcastStateClient) {
      summary.podcastCompletionReplan = {
        ...podcastCompletionReplan,
        spotifyApi: (podcastStateClient as SpotifyClient).getRequestMetrics(),
      };
    }
    if (podcastCompletionReplan.replans > 0) {
      log({
        level: "INFO",
        message: `Podcasts já concluídos removidos do plano antes da escrita: ${podcastCompletionReplan.completedEpisodeUris.length} (replanejamentos: ${podcastCompletionReplan.replans}).`,
      });
    }
    // Without Gate 7B approval a band-aware simulation is an experimental
    // counterfactual and MUST NOT grant CONFIG-04 approval. With approval the
    // real run uses the same selector, so the simulation is valid evidence.
    const podcast08ExperimentalSelectionApplied = simulate &&
      !podcast08WritesApproved &&
      [...podcast08ActiveDecisions.values()].some(
        (decision) => decision.status === "ACTIVE",
      );
    // Gate 7B: a real run must never publish a legacy order for a target whose
    // saved bands were approved but could not be honored (per-event calendar,
    // strict/stateful show order, invalid limits...).
    const podcast08UnhonoredBandTargetIds = !simulate && podcast08WritesApproved
      ? podcast08ConfiguredBandTargetIds.filter(
          (targetId) =>
            podcast08ActiveDecisions.get(targetId)?.status !== "ACTIVE" &&
            runTargets.some((target) => target.targetPlaylistId === targetId),
        )
      : [];
    if (podcast08ActiveConfig.length > 0) {
      summary.podcast08ActiveGate = {
        gate: 5,
        mode: "ACTIVE_REQUESTED",
        simulate,
        spotifyWritesEnabled: !simulate && podcast08WritesApproved,
        realRunApprovalEligible: !podcast08ExperimentalSelectionApplied,
        targets: podcast08ActiveConfig.map((entry) => ({
          ...entry,
          runtime: podcast08ActiveDecisions.get(entry.targetPlaylistId) ?? null,
        })),
      };
      podcast08ActiveDecisions.clear();
    }
    if (podcast08UnhonoredBandTargetIds.length > 0) {
      const error =
        "PODCAST-08: geração real bloqueada. O destino tem faixas de duração, mas o planner não pôde aplicá-las (programa com ordem estrita/sequencial, composição por evento CALENDAR-03/04 ou limites inválidos); a playlist não foi alterada.";
      summary.podcast08PilotPrewriteGuard = {
        gate: "7B",
        status: "BLOCKED_BANDS_NOT_HONORED",
        targetIds: podcast08UnhonoredBandTargetIds,
        spotifyWrites: false,
      };
      log({ level: "ERROR", message: error, data: summary.podcast08PilotPrewriteGuard });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }
    // Observe only the final, fully collected canonical planner contexts.
    // This is never invoked for real updates; no extra Spotify calls or writes.
    if (podcast08BandsByTargetId.size > 0 && !incremental.failure) {
      try {
        const storedSettings = await prisma.podcastDurationBandSettings.findUnique({
          where: { userId },
          select: { shortMaxMinutes: true, mediumMaxMinutes: true },
        });
        const limits = storedSettings
          ? parsePodcastDurationBandLimits(storedSettings)
          : DEFAULT_PODCAST_DURATION_BAND_LIMITS;
        if (!limits) {
          summary.podcast08Shadow = {
            gate: 4,
            mode: "SHADOW",
            status: "ABSTAIN_INVALID_GLOBAL_LIMITS",
            plannerInfluence: false,
            spotifyWrites: false,
          };
        } else {
          summary.podcast08Shadow = evaluatePodcast08FinalSimulationShadow({
            finalPlan: plan,
            contexts: podcast08Contexts,
            bandsByTargetId: podcast08BandsByTargetId,
            limits,
            extraConfigurationDatabaseReads: 1,
          });
        }
      } catch (error) {
        // Diagnostics must never alter or fail the authoritative simulation.
        summary.podcast08Shadow = {
          gate: 4,
          mode: "SHADOW",
          status: "ABSTAIN_EVIDENCE_UNAVAILABLE",
          reason: error instanceof Error ? error.name : "UNKNOWN",
          plannerInfluence: false,
          spotifyWrites: false,
        };
      } finally {
        podcast08Contexts.clear();
      }
    }
    if (opts.podcast08EphemeralPreview) {
      // This run must not be reused as productive CONFIG-04 approval evidence.
      // It is diagnostic even if the legacy plan passed composition quality.
      summary.podcast08SimulationOnly = true;
      summary.podcast08PreviewNotForApproval = true;
    }
    // #559 checkpoint A: under OFF, snippetsInPodcastRole is the exact
    // per-target delta an unchecked destination would lose once ACTIVE.
    summary.podcastSnippet = {
      mode: podcastSnippetMode,
      targets: plan.targets.map((planned) => {
        const runTarget = runTargets.find(
          (entry) => entry.targetPlaylistId === planned.targetPlaylistId,
        );
        return podcastSnippetTargetEvidence({
          targetPlaylistId: planned.targetPlaylistId,
          policy: runTarget?.podcastSnippetPolicy,
          allowPodcastSnippets:
            allowPodcastSnippetsByTargetId.get(planned.targetPlaylistId) === true,
          items: planned.result.items,
        });
      }),
    };
    const qualityFailures = incremental.qualityFailures;
    summary.qualityPassed =
      qualityFailures.length === 0 && !podcast08ExperimentalSelectionApplied &&
      !Boolean(opts.podcast08EphemeralPreview) &&
      !audiobookGateDApprovalBlocked;
    if (audiobookGateDApprovalBlocked) {
      summary.audiobookGateDSimulationOnly = true;
      log({
        level: "INFO",
        message: "AUDIOBOOK-02: simulação com overlay protegido não aprova geração real; duração virtual apenas em SHADOW.",
      });
    }
    if (podcast08ExperimentalSelectionApplied) {
      summary.podcast08SimulationOnly = true;
      log({
        level: "INFO",
        message: "PODCAST-08 piloto de simulação: a seleção por faixas não aprova execução real; manter CONFIG-04 bloqueado até Gate 7.",
      });
    }
    summary.qualityFailures = qualityFailures.map((planned) => ({
      name: planned.name,
      requestedPodcastPercent: planned.result.stats.requestedPodcastPercent,
      actualPodcastPercent: planned.result.stats.actualPodcastPercent,
      mixDeviationPoints: planned.result.stats.mixDeviationPoints,
      podcastShortfallMs: planned.result.stats.podcastShortfallMs,
      musicShortfallMs: planned.result.stats.musicShortfallMs,
      poolExhausted: planned.result.stats.poolExhausted,
      reason: qualityReason(planned.result.stats),
    }));

    for (const failure of qualityFailures) {
      log({
        level: "WARN",
        message: `Target "${failure.name}" failed composition quality after incremental collection: ${qualityReason(failure.result.stats)}`,
      });
    }

    if (!simulate && qualityFailures.length > 0) {
      const error =
        "A geração foi bloqueada antes de alterar o Spotify porque, mesmo após buscar os lotes necessários, o plano não conseguiu atender às regras de composição configuradas.";
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const targetByPlanId = new Map(targets.map((target) => [target.id, target]));
    const musicOrderEvidenceByTargetId = new Map<string, MusicOrderEvidence>();
    const musicOrderPreviewViolations: Array<{
      targetPlaylistId: string;
      targetName: string;
      expectedOrderHash: string;
      actualOrderHash: string;
    }> = [];

    for (const planned of plan.targets) {
      const target = targetByPlanId.get(planned.targetPlaylistId);
      if (!target) continue;

      const keepFilled = opts.keepFilledByTargetId?.[target.id] ?? null;
      const reusedEvidence = keepFilled
        ? null
        : opts.musicOrderSimulationEvidence?.[target.id] ?? null;
      const seed =
        target.musicOrderMode === "RANDOMIZED"
          ? reusedEvidence?.seed ?? createMusicOrderSeed(run.id, target.id)
          : null;
      const preservedUris = new Set(keepFilled?.preservedUris ?? []);
      const preservedPrefix: typeof planned.result.items = [];
      const orderableSuffix: typeof planned.result.items = [];
      let suffixStarted = false;
      for (const item of planned.result.items) {
        if (!suffixStarted && preservedUris.has(item.uri)) {
          preservedPrefix.push(item);
        } else {
          suffixStarted = true;
          orderableSuffix.push(item);
        }
      }
      const ordered = applyMusicOrder(
        keepFilled ? orderableSuffix : planned.result.items,
        target.musicOrderMode,
        seed,
        reusedEvidence ? "SIMULATION" : seed ? "RUN" : null,
      );
      if (keepFilled) {
        planned.result.items = [...preservedPrefix, ...ordered.items].map(
          (item, position) => ({ ...item, position }),
        );
        ordered.evidence.orderHash = playlistOrderHash(planned.result.items);
        ordered.evidence.musicCount = planned.result.items.filter(
          (item) => item.type === "MUSIC",
        ).length;
      } else {
        planned.result.items = ordered.items;
      }
      musicOrderEvidenceByTargetId.set(target.id, ordered.evidence);
    }

    const discoveryBaselinePlan = plan;

    const discoveryCandidatePlan =
      await applyDiscoveryGate5HForCurrentRun({
        plan,
        targets: runTargets,
        blockedMusicTrackIdsByTargetId,
        keepFilledTargetIds: new Set(
          Object.keys(opts.keepFilledByTargetId ?? {}),
        ),
      });

    const targetSharingPostprocessGuard =
      guardTargetSharingPostprocess({
        baseline: discoveryBaselinePlan,
        candidate: discoveryCandidatePlan,
        sharingPolicyByTargetId,
        externalReservationsByUri,
      });

    plan = targetSharingPostprocessGuard.plan;

    summary.targetSharingPostprocessGuard = {
      mode: "FAIL_CLOSED",
      action: targetSharingPostprocessGuard.abstained
        ? "ABSTAIN_DISCOVERY_KEEP_BASELINE"
        : "KEEP_POSTPROCESSED_PLAN",
      baselineViolationCount:
        targetSharingPostprocessGuard.baselineViolations.length,
      candidateViolationCount:
        targetSharingPostprocessGuard.candidateViolations.length,
      violations:
        targetSharingPostprocessGuard.candidateViolations.slice(0, 100),
    };

    if (targetSharingPostprocessGuard.abstained) {
      recordDiscoveryTargetSharingAbstention(
        targetSharingPostprocessGuard.candidateViolations,
      );

      log({
        level: "WARN",
        message:
          "TARGET-SCOPE-01 preservou o baseline porque o pós-processamento de discovery introduziu conflito de compartilhamento entre destinos.",
        data: targetSharingPostprocessGuard.candidateViolations,
      });
    }

    for (const planned of plan.targets) {
      const target = targetByPlanId.get(planned.targetPlaylistId);
      if (!target) continue;
      const evidence = musicOrderEvidenceByTargetId.get(target.id);
      if (evidence) {
        evidence.orderHash = playlistOrderHash(planned.result.items);
        evidence.musicCount = planned.result.items.filter(
          (item) => item.type === "MUSIC",
        ).length;
      }
      const keepFilled = opts.keepFilledByTargetId?.[target.id] ?? null;
      const reusedEvidence = keepFilled
        ? null
        : opts.musicOrderSimulationEvidence?.[target.id] ?? null;
      if (
        !keepFilled &&
        !simulate &&
        reusedEvidence &&
        evidence &&
        evidence.orderHash !== reusedEvidence.orderHash
      ) {
        musicOrderPreviewViolations.push({
          targetPlaylistId: target.id,
          targetName: target.name,
          expectedOrderHash: reusedEvidence.orderHash,
          actualOrderHash: evidence.orderHash,
        });
      }
    }

    if (musicOrderPreviewViolations.length > 0) {
      summary.musicOrderPreviewViolations = musicOrderPreviewViolations;
      const error =
        "A geração foi bloqueada antes de alterar o Spotify porque a ordem final mudou desde a simulação aprovada. Simule novamente antes de publicar.";
      log({ level: "ERROR", message: error, data: musicOrderPreviewViolations });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const targetSharingViolations = findTargetSharingViolations({
      targets: plan.targets.map((planned) => ({
        targetPlaylistId: planned.targetPlaylistId,
        name: planned.name,
        uris: planned.result.items.map((item) => item.uri),
      })),
      sharingPolicyByTargetId,
      externalReservationsByUri,
    });

    summary.targetSharingFinalValidation = {
      gate: 5,
      mode: "ACTIVE",
      plannerInfluence: true,
      violationCount: targetSharingViolations.length,
      violations: targetSharingViolations.slice(0, 100),
    };

    if (targetSharingViolations.length > 0) {
      const error =
        "A geração foi bloqueada antes de alterar o Spotify porque o plano final viola a política de compartilhamento entre destinos.";
      log({
        level: "ERROR",
        message: error,
        data: targetSharingViolations,
      });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const sequenceViolations = sequencePrewriteViolations(
      plan.targets,
      targetByPlanId,
      audiobookSequenceOffsetByTargetId,
    );

    if (!simulate && sequenceViolations.length > 0) {
      summary.sequenceViolations = sequenceViolations;
      const error =
        "A geração foi bloqueada antes de alterar o Spotify porque o plano divergiu da sequência configurada.";
      log({ level: "ERROR", message: error, data: sequenceViolations });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const podcastAuthorityViolations = plan.targets.flatMap((planned) =>
      planned.result.items
        .filter(
          (item) =>
            item.type === "PODCAST" &&
            Boolean(item.programId) &&
            authoritativePodcastProgramIds.has(item.programId!) &&
            item.sourceSpotifyType !== "SHOW",
        )
        .map((item) => ({
          targetPlaylistId: planned.targetPlaylistId,
          targetName: planned.name,
          uri: item.uri,
          programId: item.programId,
          sourceSpotifyType: item.sourceSpotifyType ?? null,
        })),
    );

    if (!simulate && podcastAuthorityViolations.length > 0) {
      summary.podcastAuthorityViolations = podcastAuthorityViolations;
      const error =
        "A geração foi bloqueada antes de alterar o Spotify porque um programa com fonte SHOW autoritativa recebeu candidato de uma fonte genérica.";
      log({ level: "ERROR", message: error, data: podcastAuthorityViolations });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    const durationLimitViolations = plan.targets.flatMap((planned) => {
      const maxDurationMs =
        resolvedDurationByTargetId.get(planned.targetPlaylistId)
          ?.podcastEpisodeMaxDurationMs ?? null;
      if (maxDurationMs === null) return [];

      return planned.result.items
        .filter(
          (item) =>
            item.type === "PODCAST" &&
            Math.max(0, item.durationMs) > maxDurationMs,
        )
        .map((item) => ({
          targetPlaylistId: planned.targetPlaylistId,
          targetName: planned.name,
          uri: item.uri,
          durationMs: item.durationMs,
          maxDurationMs,
        }));
    });

    if (!simulate && durationLimitViolations.length > 0) {
      summary.podcastDurationLimitViolations = durationLimitViolations;
      const error =
        "A geração foi bloqueada antes de alterar o Spotify porque um podcast excedeu a duração máxima efetiva do destino.";
      log({ level: "ERROR", message: error, data: durationLimitViolations });
      await finalizeRun(run.id, "FAILED", logs, summary, error);
      return { runId: run.id, status: "FAILED" };
    }

    if (!simulate) {
      const liveTargets = await prisma.targetPlaylist.findMany({
        where: {
          userId,
          enabled: true,
          ...(targetScope ? { id: { in: targetScope } } : {}),
        },
        select: {
          id: true,
          name: true,
          durationMode: true,
          calendarMode: true,
          maxTracksPerArtist: true,
          maxTracksPerAlbum: true,
          calendarSelections: {
            select: {
              calendarSelection: {
                select: {
                  googleCalendarId: true,
                  selected: true,
                  userId: true,
                },
              },
            },
          },
        },
      });
      const liveQueryableCalendars = await prisma.calendarSelection.findMany({
        where: { userId, selected: true },
        select: { googleCalendarId: true, usedForDuration: true },
      });
      const liveQueryableCalendarIds = liveQueryableCalendars.map(
        (calendar) => calendar.googleCalendarId,
      );
      const liveLegacyDurationCalendarIds = liveQueryableCalendars
        .filter((calendar) => calendar.usedForDuration)
        .map((calendar) => calendar.googleCalendarId);
      const originalTargetById = new Map(targets.map((target) => [target.id, target]));
      const liveTargetById = new Map(liveTargets.map((target) => [target.id, target]));

      const targetCalendarConfigurationChanges = targets.flatMap((target) => {
        const live = liveTargetById.get(target.id);
        if (!live) return [];

        if (live.durationMode !== target.durationMode) {
          return [{ targetPlaylistId: target.id, targetName: target.name }];
        }
        if (target.durationMode !== "CALENDAR") return [];

        const originalScope = calendarScopeByTargetId.get(target.id);
        if (!originalScope) {
          return [{ targetPlaylistId: target.id, targetName: target.name }];
        }

        const liveLinkedCalendars = live.calendarSelections.map(
          (entry) => entry.calendarSelection,
        );
        if (
          live.calendarMode === "SELECTED" &&
          (liveLinkedCalendars.length === 0 ||
            liveLinkedCalendars.some(
              (calendar) => calendar.userId !== userId || !calendar.selected,
            ))
        ) {
          return [{ targetPlaylistId: target.id, targetName: target.name }];
        }

        const liveScope = resolveTargetCalendarScope({
          mode: live.calendarMode,
          selectedGoogleCalendarIds: liveLinkedCalendars.map(
            (calendar) => calendar.googleCalendarId,
          ),
          queryableCalendarIds: liveQueryableCalendarIds,
          legacyDurationCalendarIds: liveLegacyDurationCalendarIds,
        });

        if (
          liveScope.mode !== "LEGACY_GLOBAL" &&
          liveScope.calendarIds.length === 0
        ) {
          return [{ targetPlaylistId: target.id, targetName: target.name }];
        }

        return targetCalendarScopesEqual(originalScope, liveScope)
          ? []
          : [{ targetPlaylistId: target.id, targetName: target.name }];
      });

      if (targetCalendarConfigurationChanges.length > 0) {
        summary.targetCalendarConfigurationChanges = targetCalendarConfigurationChanges;
        const error =
          "A geração foi bloqueada antes de alterar o Spotify porque o conjunto de calendários de um destino mudou durante o planejamento. Simule novamente antes de publicar.";
        log({ level: "ERROR", message: error, data: targetCalendarConfigurationChanges });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }

      const musicDiversityConfigurationChanges: Array<{
        targetPlaylistId: string;
        targetName: string;
        reason: string;
      }> = [];

      for (const target of targets) {
        const live = liveTargetById.get(target.id);
        if (!live) {
          musicDiversityConfigurationChanges.push({
            targetPlaylistId: target.id,
            targetName: target.name,
            reason: "TARGET_DISABLED_OR_REMOVED",
          });
          continue;
        }
        if (
          live.maxTracksPerArtist !== target.maxTracksPerArtist ||
          live.maxTracksPerAlbum !== target.maxTracksPerAlbum
        ) {
          musicDiversityConfigurationChanges.push({
            targetPlaylistId: target.id,
            targetName: target.name,
            reason: "DIVERSITY_LIMIT_CHANGED",
          });
        }
      }
      for (const live of liveTargets) {
        if (!originalTargetById.has(live.id)) {
          musicDiversityConfigurationChanges.push({
            targetPlaylistId: live.id,
            targetName: live.name,
            reason: "TARGET_ENABLED_DURING_RUN",
          });
        }
      }

      if (musicDiversityConfigurationChanges.length > 0) {
        summary.musicDiversityConfigurationChanges =
          musicDiversityConfigurationChanges;
        const error =
          "A geração foi bloqueada antes de alterar o Spotify porque a configuração de diversidade mudou desde o início do planejamento. Simule novamente antes de publicar.";
        log({
          level: "ERROR",
          message: error,
          data: musicDiversityConfigurationChanges,
        });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }

      const musicDiversityViolations = plan.targets.flatMap((planned) => {
        const live = liveTargetById.get(planned.targetPlaylistId);
        if (!live) return [];
        return validatePlannedMusicDiversity(
          planned.targetPlaylistId,
          planned.name,
          planned.result.items,
          live.maxTracksPerArtist,
          live.maxTracksPerAlbum,
        );
      });

      if (musicDiversityViolations.length > 0) {
        summary.musicDiversityViolations = musicDiversityViolations;
        const error =
          "A geração foi bloqueada antes de alterar o Spotify porque o plano final violou a diversidade configurada. Simule novamente antes de publicar.";
        log({ level: "ERROR", message: error, data: musicDiversityViolations });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }
    }

    await persistGenerationCheckpoint(run.id, "PLAN_READY", {
      targetCount: plan.targets.length,
    });
    await persistGenerationCheckpoint(run.id, "PREWRITE_START", {
      targetCount: plan.targets.length,
    });

    if (!simulate) writer = await SpotifyClient.forUser(userId);

    if (!simulate && writer) {
      const reservationSnapshotViolations: Array<{
        spotifyPlaylistId: string;
        expected: string;
        actual: string;
      }> = [];
      for (const [spotifyPlaylistId, expected] of Object.entries(
        opts.reservedTargetSnapshots ?? {},
      )) {
        const actual = await writer.getPlaylistSnapshotId(spotifyPlaylistId);
        if (actual !== expected) {
          reservationSnapshotViolations.push({ spotifyPlaylistId, expected, actual });
        }
      }
      if (reservationSnapshotViolations.length > 0) {
        summary.externalReservationSnapshotViolations =
          reservationSnapshotViolations;
        const error =
          "A geração agendada foi bloqueada antes de alterar o Spotify porque outro destino mudou depois de reservar sua exclusividade.";
        log({ level: "ERROR", message: error, data: reservationSnapshotViolations });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }

      const snapshotViolations: Array<{
        targetPlaylistId: string;
        targetName: string;
        expected: string;
        actual: string | null;
      }> = [];
      for (const target of targets) {
        const patch = opts.keepFilledByTargetId?.[target.id];
        const rebuild = opts.rebuildByTargetId?.[target.id];
        const expected = patch?.snapshotBefore ?? rebuild?.snapshotBefore ?? null;
        if (!expected) continue;
        if (!target.spotifyPlaylistId) {
          snapshotViolations.push({
            targetPlaylistId: target.id,
            targetName: target.name,
            expected,
            actual: null,
          });
          continue;
        }
        const actual = await writer.getPlaylistSnapshotId(target.spotifyPlaylistId);
        if (actual !== expected) {
          snapshotViolations.push({
            targetPlaylistId: target.id,
            targetName: target.name,
            expected,
            actual,
          });
        }
      }
      if (snapshotViolations.length > 0) {
        summary.scheduledTargetSnapshotViolations = snapshotViolations;
        const error =
          "A manutenção foi bloqueada antes de alterar o Spotify porque um destino mudou depois da leitura canônica. Tente novamente no próximo ciclo.";
        log({ level: "ERROR", message: error, data: snapshotViolations });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }
    }

    if (!simulate) {
      let podcastPrewrite;

      try {
        podcastPrewrite = await checkPodcastCompletionBeforeWrite(
          userId,
          plan.targets.map((planned) => ({
            targetPlaylistId: planned.targetPlaylistId,
            targetName: planned.name,
            items: planned.result.items,
          })),
          new Date(),
          { episodeReader: (episodeId) => writer!.getEpisodePlaybackState(episodeId) },
        );
      } catch (error) {
        const providerError = errorMessage(error);
        summary.podcastPrewriteRevalidation = {
          status: "FAILED",
          error: providerError,
        };
        const message =
          `A geração foi bloqueada antes de alterar o Spotify porque não foi possível ` +
          `revalidar o estado final dos podcasts: ${providerError}`;
        log({ level: "ERROR", message });
        await finalizeRun(run.id, "FAILED", logs, summary, message);
        return { runId: run.id, status: "FAILED" };
      }

      summary.podcastPrewriteRevalidation = {
        status:
          podcastPrewrite.violations.length === 0 ? "PASSED" : "BLOCKED",
        checkedEpisodeCount: podcastPrewrite.checkedEpisodeIds.length,
        checkedEpisodeIds: podcastPrewrite.checkedEpisodeIds,
        violations: podcastPrewrite.violations,
      };

      if (podcastPrewrite.violations.length > 0) {
        const error =
          "A geração foi bloqueada antes de alterar o Spotify porque um ou mais " +
          "podcasts sem replay explícito ficaram concluídos ou não puderam ser " +
          "validados após o planejamento. O próximo ciclo deverá planejar novamente.";
        log({ level: "ERROR", message: error, data: podcastPrewrite.violations });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }
    }

    const gate5hState = currentDiscoveryRuntimeState()?.gate5h ?? null;
    if (!simulate && gate5hState?.attempted) {
      try {
        await revalidateMusicRepeatBeforeRealWrite(plan);
        summary.musicRepeatFinalRevalidation = {
          status: "PASSED",
          gate5hAttempted: true,
        };
      } catch (error) {
        const message = errorMessage(error);
        summary.musicRepeatFinalRevalidation = {
          status: "BLOCKED",
          gate5hAttempted: true,
          error: message,
        };
        log({ level: "ERROR", message });
        await finalizeRun(run.id, "FAILED", logs, summary, message);
        return { runId: run.id, status: "FAILED" };
      }
    }

    // #559: the Snippet checkbox is part of the plan. If it changed while
    // this run was planning, the plan no longer matches the destination: block
    // before any Spotify write instead of publishing a stale composition.
    if (!simulate && podcastSnippetMode === "ACTIVE" && plan.targets.length > 0) {
      const live = await prisma.targetPlaylist.findMany({
        where: { userId, id: { in: plan.targets.map((planned) => planned.targetPlaylistId) } },
        select: { id: true, allowPodcastSnippets: true },
      });
      const changed = live
        .filter((row) => row.allowPodcastSnippets !== allowPodcastSnippetsByTargetId.get(row.id))
        .map((row) => row.id);
      if (changed.length > 0) {
        const error =
          "A opção \"Permitir Podcast Snippet\" mudou durante a geração. Nada foi alterado no Spotify; gere novamente.";
        summary.podcastSnippetPrewrite = {
          status: "BLOCKED_PREFERENCE_CHANGED",
          targetIds: changed,
          spotifyWrites: false,
        };
        log({ level: "ERROR", message: error, data: summary.podcastSnippetPrewrite });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }
    }

    // CALENDAR-05 (#553): last prewrite check. The event may have been cancelled
    // or moved while this run was planning; its playlist must not be published.
    const eventScopesToWrite = simulate
      ? []
      : plan.targets.flatMap((planned) => {
          const scope = opts.eventScopeByTargetId?.[planned.targetPlaylistId];
          return scope ? [{ targetId: planned.targetPlaylistId, scope }] : [];
        });
    if (eventScopesToWrite.length > 0) {
      const eventCheck = await checkEventScopesBeforeWrite(eventScopesToWrite, (targetId) => {
        const target = targets.find((entry) => entry.id === targetId)!;
        return computeCalendarDuration(
          userId,
          calendarScopeByTargetId.get(targetId)?.calendarIds ?? [],
          date,
          { mode: target.calendarEventFilterMode, marker: target.calendarEventMarker },
        );
      });
      summary.calendarEventPrewrite = {
        ...eventCheck,
        spotifyWrites: eventCheck.status === "PASSED",
      };
      if (eventCheck.status !== "PASSED") {
        // A moved event has its own schedule key, so only an unreadable
        // calendar is worth retrying in this slot.
        if (eventCheck.status === "BLOCKED_CALENDAR_UNAVAILABLE") {
          summary.retryableBeforeWrite = true;
        }
        const error =
          eventCheck.status === "BLOCKED_EVENT_CHANGED"
            ? "O evento foi cancelado ou alterado durante a geração. A playlist foi mantida sem alterações no Spotify."
            : "Não foi possível conferir o evento no calendário antes de publicar. A playlist foi mantida sem alterações no Spotify.";
        log({ level: "ERROR", message: error, data: summary.calendarEventPrewrite });
        await finalizeRun(run.id, "FAILED", logs, summary, error);
        return { runId: run.id, status: "FAILED" };
      }
    }

    await persistGenerationCheckpoint(run.id, "PREWRITE_DONE", {
      targetCount: plan.targets.length,
    });

    const targetById = new Map(targets.map((target) => [target.id, target]));
    let anyFailed = false;
    const inferredSkipSignalIdsToConsume: string[] = [];

    for (const planned of plan.targets) {
      const target = targetById.get(planned.targetPlaylistId)!;
      const { items, stats } = planned.result;
      const resolvedDuration = resolvedDurationByTargetId.get(target.id);
      const calendar = resolvedDuration?.calendar ?? null;
      const podcastEpisodeMaxDurationMs =
        resolvedDuration?.podcastEpisodeMaxDurationMs ?? null;
      const musicOrderEvidence = musicOrderEvidenceByTargetId.get(target.id) ?? null;
      const calendarScope = calendarScopeByTargetId.get(target.id) ?? null;

      const targetSummary: Record<string, unknown> = {
        targetPlaylistId: target.id,
        name: target.name,
        planned: items.length,
        musicOrderMode: target.musicOrderMode,
        musicOrderSeed: musicOrderEvidence?.seed ?? null,
        musicOrderSeedSource: musicOrderEvidence?.seedSource ?? null,
        musicOrderHash: musicOrderEvidence?.orderHash ?? null,
        musicOrderChanged: musicOrderEvidence?.changed ?? false,
        maxTracksPerArtist: target.maxTracksPerArtist,
        maxTracksPerAlbum: target.maxTracksPerAlbum,
        scheduledPolicy: opts.scheduledPolicyByTargetId?.[target.id] ?? null,
        targetDurationMs: resolvedDuration?.durationMs ?? 0,
        calendarDurationStrategy: target.calendarDurationStrategy,
        calendarScopeMode: calendarScope?.mode ?? null,
        calendarIds: calendarScope?.calendarIds ?? [],
        sequencePattern: parseSequencePattern(target.sequencePattern),
        ...stats,
        musicCount: items.filter((item) => item.type === "MUSIC").length,
        podcastCount: items.filter((item) => item.type === "PODCAST").length,
        musicDurationMs: items
          .filter((item) => item.type === "MUSIC")
          .reduce((sum, item) => sum + Math.max(0, item.durationMs), 0),
        podcastDurationMs: items
          .filter((item) => item.type === "PODCAST")
          .reduce((sum, item) => sum + Math.max(0, item.durationMs), 0),
        totalMinutes: Math.round(stats.totalDurationMs / 60_000),
        qualityReason: stats.compositionQualityPassed ? null : qualityReason(stats),
        podcastEpisodeMaxDurationMode: target.podcastEpisodeMaxDurationMode,
        podcastEpisodeMaxDurationMs,
        podcastEpisodeMaxDurationMinutes:
          podcastEpisodeMaxDurationMs === null
            ? null
            : Math.round(podcastEpisodeMaxDurationMs / 60_000),
        ...(calendar
          ? {
              calendarEventCount: calendar.matchedEvents,
              calendarTimedEventCount: calendar.timedEvents,
              calendarEventFilterMode: calendar.filterMode,
              calendarEventMarker: calendar.marker,
              calendarDurationMinutes: Math.round(calendar.durationMs / 60_000),
              calendarMaxEventDurationMinutes: Math.round(
                calendar.maxEventDurationMs / 60_000,
              ),
            }
          : {}),
      };

      try {
        if (!simulate) {
          await assertGenerationRunWritable(
            run.id,
            opts.assertGenerationRunStillActive,
            { userId, targetPlaylistId: target.id },
          );
          providerWriteStarted = true;
          await persistGenerationCheckpoint(run.id, "PROVIDER_WRITE_START", {
            targetPlaylistId: target.id,
          });

          const playlistId = await ensureSpotifyPlaylist(writer!, target);
          const patch = opts.keepFilledByTargetId?.[target.id] ?? null;
          if (!patch) {
            const rebuild = opts.rebuildByTargetId?.[target.id] ?? null;
            if (rebuild) {
              const currentSnapshot = await writer!.getPlaylistSnapshotId(playlistId);
              if (currentSnapshot !== rebuild.snapshotBefore) {
                throw new Error(
                  `Target "${target.name}" changed after its final rebuild preflight`,
                );
              }
            }
            await assertGenerationRunWritable(
              run.id,
              opts.assertGenerationRunStillActive,
              { userId, targetPlaylistId: target.id },
            );
            const preserving = audiobookPreservingByTargetId.get(target.id);
            const snapshotAfter = preserving?.eligible
              ? await writeAroundAudiobook(writer!, {
                  userId,
                  playlistId,
                  finalUris: items.map((item) => item.uri),
                  targetSummary,
                })
              : await writer!.replacePlaylistItems(
                  playlistId,
                  items.map((item) => item.uri),
                );
            targetSummary.applied = true;
            targetSummary.snapshotAfter = snapshotAfter;
            if (rebuild) {
              targetSummary.snapshotBefore = rebuild.snapshotBefore;
              targetSummary.validDurationBeforeMs = null;
              targetSummary.removedDurationMs = rebuild.currentDurationMs;
              targetSummary.addedDurationMs = stats.totalDurationMs;
              targetSummary.preservedCount = 0;
              targetSummary.removedCount = rebuild.currentCount;
              targetSummary.addedCount = items.length;
              targetSummary.addedMusicCount = items.filter(
                (item) => item.type === "MUSIC",
              ).length;
              targetSummary.addedPodcastCount = items.filter(
                (item) => item.type === "PODCAST",
              ).length;
              targetSummary.addedMusicDurationMs = items
                .filter((item) => item.type === "MUSIC")
                .reduce((sum, item) => sum + Math.max(0, item.durationMs), 0);
              targetSummary.addedPodcastDurationMs = items
                .filter((item) => item.type === "PODCAST")
                .reduce((sum, item) => sum + Math.max(0, item.durationMs), 0);
              targetSummary.maintenanceNoop = false;
            }
          } else {
            const currentSnapshot = await writer!.getPlaylistSnapshotId(playlistId);
            if (currentSnapshot !== patch.snapshotBefore) {
              throw new Error(
                `Target "${target.name}" changed after its final maintenance preflight`,
              );
            }

            const finalUris = items.map((item) => item.uri);
            const finalUriSet = new Set(finalUris);
            const preservedUriSet = new Set(patch.preservedUris);
            const addedItems = items.filter((item) => !preservedUriSet.has(item.uri));
            const addedUris = addedItems.map((item) => item.uri);
            const addedUriSet = new Set(addedUris);
            const droppedPreservedUris = patch.preservedUris.filter(
              (uri) => !finalUriSet.has(uri),
            );
            const effectiveRemoveUris = [
              ...new Set([...patch.removeUris, ...droppedPreservedUris]),
            ];
            const forceReplace =
              patch.forceReplace ||
              effectiveRemoveUris.some((uri) => addedUriSet.has(uri));
            const preservedCandidates = opts.preservedByTargetId?.[target.id] ?? [];
            const droppedDurationMs = preservedCandidates
              .filter((item) => droppedPreservedUris.includes(item.uri))
              .reduce((sum, item) => sum + Math.max(0, item.durationMs), 0);
            const addedDurationMs = addedItems.reduce(
              (sum, item) => sum + Math.max(0, item.durationMs),
              0,
            );

            let snapshotAfter: string | null = currentSnapshot;
            let applied = false;
            if (forceReplace) {
              await assertGenerationRunWritable(
                run.id,
                opts.assertGenerationRunStillActive,
                { userId, targetPlaylistId: target.id },
              );
              snapshotAfter = await writer!.replacePlaylistItems(playlistId, finalUris);
              applied = true;
            } else {
              if (addedUris.length > 0) {
                await assertGenerationRunWritable(
                  run.id,
                  opts.assertGenerationRunStillActive,
                  { userId, targetPlaylistId: target.id },
                );
                snapshotAfter =
                  (await writer!.appendPlaylistItems(playlistId, addedUris)) ??
                  snapshotAfter;
                applied = true;
              }
              if (effectiveRemoveUris.length > 0) {
                await assertGenerationRunWritable(
                  run.id,
                  opts.assertGenerationRunStillActive,
                  { userId, targetPlaylistId: target.id },
                );
                snapshotAfter =
                  (await writer!.removePlaylistItems(
                    playlistId,
                    effectiveRemoveUris,
                    snapshotAfter ?? currentSnapshot,
                  )) ?? snapshotAfter;
                applied = true;
              }
            }

            targetSummary.applied = applied;
            targetSummary.maintenanceNoop = !applied;
            targetSummary.targetDurationMs = patch.targetDurationMs;
            targetSummary.validDurationBeforeMs = patch.validDurationBeforeMs;
            targetSummary.removedDurationMs =
              patch.removedDurationMs + droppedDurationMs;
            targetSummary.addedDurationMs = addedDurationMs;
            targetSummary.preservedCount = items.length - addedItems.length;
            targetSummary.removedCount =
              patch.removedCount + droppedPreservedUris.length;
            targetSummary.addedCount = addedItems.length;
            targetSummary.addedMusicCount = addedItems.filter(
              (item) => item.type === "MUSIC",
            ).length;
            targetSummary.addedPodcastCount = addedItems.filter(
              (item) => item.type === "PODCAST",
            ).length;
            targetSummary.addedMusicDurationMs = addedItems
              .filter((item) => item.type === "MUSIC")
              .reduce((sum, item) => sum + Math.max(0, item.durationMs), 0);
            targetSummary.addedPodcastDurationMs = addedItems
              .filter((item) => item.type === "PODCAST")
              .reduce((sum, item) => sum + Math.max(0, item.durationMs), 0);
            targetSummary.unknownReplayPolicyCount = patch.unknownReplayPolicyCount;
            targetSummary.snapshotBefore = patch.snapshotBefore;
            targetSummary.snapshotAfter = snapshotAfter;
            targetSummary.minimalPatch = !forceReplace;
            targetSummary.droppedPreservedCount = droppedPreservedUris.length;
          }

          await persistGenerationCheckpoint(run.id, "PROVIDER_WRITE_DONE", {
            targetPlaylistId: target.id,
            applied: targetSummary.applied === true,
          });
        } else {
          targetSummary.applied = false;
        }

        await persistGenerationCheckpoint(run.id, "PERSIST_ITEMS_START", {
          targetPlaylistId: target.id,
          itemCount: items.length,
        });

        await prisma.generationItem.createMany({
          data: items.map((item) => ({
            runId: run.id,
            targetPlaylistId: target.id,
            position: item.position,
            contentType: item.type,
            spotifyUri: item.uri,
            title: item.title,
            subtitle: item.subtitle,
            programId: item.programId,
            durationMs: item.durationMs,
            spotifyTrackId: item.spotifyTrackId,
            primaryArtistId: item.primaryArtistId,
            albumId: item.albumId,
            originalDurationMs: item.originalDurationMs,
            resumePositionMs: item.resumePositionMs,
            sourceSpotifyType: item.sourceSpotifyType,
            sourceSpotifyId: item.sourceSpotifyId,
            sourceIncludePlayed: item.sourceIncludePlayed,
            ...(item.compositionRole && item.compositionRole !== item.type
              ? { compositionRole: item.compositionRole }
              : {}),
          })),
        });

        await persistGenerationCheckpoint(run.id, "PERSIST_ITEMS_DONE", {
          targetPlaylistId: target.id,
          itemCount: items.length,
        });

        log({
          level: "INFO",
          message: `Target "${target.name}": ${items.length} items, ${Math.round(
            stats.totalDurationMs / 60_000,
          )} min, ${stats.actualPodcastPercent}% podcast${simulate ? " (simulated)" : ""}`,
        });

        if (!simulate) {
          for (const signal of pendingInferredSkipsByTargetId.get(target.id) ?? []) {
            inferredSkipSignalIdsToConsume.push(signal.id);
          }
        }
      } catch (error) {
        anyFailed = true;
        targetSummary.error = errorMessage(error);
        if (isSpotifyWriteTimeout(error)) {
          // #435 Gate 3H: never retry blindly in-process; the scheduler retries
          // the slot later from a fresh read of the live playlist.
          targetSummary.ambiguousWriteTimeout = true;
          targetSummary.writeOutcome = "UNKNOWN_TIMEOUT";
        }
        log({
          level: "ERROR",
          message: `Failed to apply target "${target.name}": ${errorMessage(error)}`,
        });
      }

      (summary.targets as unknown[]).push(targetSummary);
    }

    summary.skipped = skipped.map((target) => target.name);
    // #453: canonical, target-scoped evidence for calendar-only skips.
    // Keep the legacy names array for existing summary consumers.
    summary.calendarSkippedTargets = skipped.map((target) => ({
      targetPlaylistId: target.id,
      reason:
        target.emptyCalendarBehavior === "KEEP"
          ? "CALENDAR_EMPTY_KEEP"
          : "CALENDAR_EMPTY_SKIP",
    }));

    let inferredSkipConsumedCount = 0;
    if (!simulate && inferredSkipSignalIdsToConsume.length > 0) {
      try {
        inferredSkipConsumedCount = await prismaMusicPreferenceSignalStore.consume(
          userId,
          inferredSkipSignalIdsToConsume,
          run.id,
          date,
        );
      } catch (error) {
        log({
          level: "WARN",
          message: `MUSIC-05 signal consumption failed: ${errorMessage(error)}`,
        });
      }
    }
    summary.musicInferredSkip = {
      simulate,
      error: music05Error,
      analysis: music05Analysis?.targets ?? [],
      suppressedByTarget: Object.fromEntries(
        [...blockedMusicTrackIdsByTargetId].map(([targetId, ids]) => [
          targetId,
          ids.size,
        ]),
      ),
      inferredSkipSuppressedCount: [
        ...blockedMusicTrackIdsByTargetId.values(),
      ].reduce((sum, ids) => sum + ids.size, 0),
      consumedSignalCount: inferredSkipConsumedCount,
    };

    summary.spotifyApi = mergeSpotifyMetrics(
      reader.getRequestMetrics(),
      writer?.getRequestMetrics() ?? null,
    );

    const status: RunStatus =
      anyFailed || degradedFailures.length > 0 ? "PARTIAL" : "SUCCESS";
    await finalizeRun(run.id, status, logs, summary);
    return { runId: run.id, status };
  } catch (error) {
    summary.spotifyApi = mergeSpotifyMetrics(
      reader?.getRequestMetrics() ?? null,
      writer?.getRequestMetrics() ?? null,
    );
    if (!providerWriteStarted && isProviderReadTimeout(error)) {
      summary.failureClass = "PROVIDER_TIMEOUT";
      summary.retryableBeforeWrite = true;
    }
    log({ level: "ERROR", message: `Run failed: ${errorMessage(error)}` });
    await finalizeRun(run.id, "FAILED", logs, summary, errorMessage(error));
    return { runId: run.id, status: "FAILED" };
  }
}

function logIncrementalBatch(
  source: SpotifyIncrementalCandidateSource,
  batch: IncrementalSourceBatch,
  log: (line: LogLine) => void,
) {
  log({
    level: "INFO",
    message: `Source "${source.label}": ${batch.candidates.length} candidates read${batch.fromCache ? " from cache" : " in next batch"}${batch.done ? " (source exhausted)" : ""}`,
  });

  if ((batch.unavailableMusicSkippedCount ?? 0) > 0) {
    log({
      level: "INFO",
      message: `Music source "${source.label}": ${batch.unavailableMusicSkippedCount} unavailable Spotify tracks excluded`,
    });
  }

  if ((batch.fullyPlayedSkippedCount ?? 0) > 0) {
    log({
      level: "INFO",
      message: `Podcast source "${source.label}": ${batch.fullyPlayedSkippedCount} fully played episodes excluded`,
    });
  }
  if ((batch.playbackPositionMissingCount ?? 0) > 0) {
    log({
      level: "WARN",
      message: `Podcast source "${source.label}": Spotify omitted playback position for ${batch.playbackPositionMissingCount} episodes; full duration used for those items`,
    });
  }
}

function logIncrementalRound(
  round: IncrementalPlanningRound,
  log: (line: LogLine) => void,
) {
  log({
    level: "INFO",
    message: `Incremental planning round ${round.round}: requested ${round.requestedKinds.join("+") || "no additional source"}; pool=${round.musicCandidates} music/${round.podcastCandidates} podcast; quality=${round.qualityPassed ? "passed" : "needs more candidates"}`,
  });
}

function sourceFailureFromConfig(
  source: IncrementalSpotifySourceConfig,
  error: unknown,
): SourceCollectionFailureRecord {
  const spotifyError = isSpotifyApiError(error) ? error : null;
  return {
    sourceId: source.id,
    source: safeConfiguredSourceLabel(source),
    kind: source.kind,
    spotifyType: source.spotifyType,
    errorKind: spotifyError?.kind ?? "SOURCE_READ_FAILED",
    status: spotifyError?.status ?? null,
    reason: spotifyError?.reason ?? null,
    operation: spotifyError?.operation ?? null,
    retryAfterSeconds: spotifyError?.retryAfterSeconds ?? null,
  };
}

function sourceFailureFromCursor(
  source: SpotifyIncrementalCandidateSource,
  error: unknown,
): SourceCollectionFailureRecord {
  const spotifyError = isSpotifyApiError(error) ? error : null;
  return {
    sourceId: source.id,
    source: source.label,
    kind: source.kind,
    spotifyType: source.spotifyType,
    errorKind: spotifyError?.kind ?? "SOURCE_READ_FAILED",
    status: spotifyError?.status ?? null,
    reason: spotifyError?.reason ?? null,
    operation: spotifyError?.operation ?? null,
    retryAfterSeconds: spotifyError?.retryAfterSeconds ?? null,
  };
}

export async function resolveTargetDuration(
  userId: string,
  target: TargetPlaylist,
  durationCalendarIds: string[],
  date: Date,
  log: (line: LogLine) => void,
  eventScope?: EventScope,
): Promise<ResolvedTargetDuration> {
  if (target.durationMode === "FIXED") {
    const podcastEpisodeMaxDurationMs = resolvePodcastEpisodeMaxDurationMs(
      target,
      null,
    );
    logPodcastEpisodeMaxDuration(target, podcastEpisodeMaxDurationMs, log);
    return {
      durationMs: (target.fixedDurationSeconds ?? 0) * 1000,
      calendar: null,
      podcastEpisodeMaxDurationMs,
    };
  }

  const dayCalendar = await computeCalendarDuration(userId, durationCalendarIds, date, {
    mode: target.calendarEventFilterMode,
    marker: target.calendarEventMarker,
  });
  const calendar = eventScope ? narrowCalendarToEvent(dayCalendar, eventScope) : dayCalendar;
  const filterDescription =
    calendar.filterMode === "MARKER"
      ? `marker ${calendar.marker ?? "(missing)"}`
      : "all timed events";

  log({
    level: "INFO",
    message: `Calendar duration for "${target.name}": ${calendar.matchedEvents}/${calendar.timedEvents} events (${filterDescription}), ${Math.round(calendar.durationMs / 60_000)} min total, largest ${Math.round(calendar.maxEventDurationMs / 60_000)} min`,
    data: {
      matchedEvents: calendar.matchedEvents,
      timedEvents: calendar.timedEvents,
      filterMode: calendar.filterMode,
      marker: calendar.marker,
      durationMs: calendar.durationMs,
      maxEventDurationMs: calendar.maxEventDurationMs,
    },
  });

  const podcastEpisodeMaxDurationMs = resolvePodcastEpisodeMaxDurationMs(
    target,
    calendar,
  );
  logPodcastEpisodeMaxDuration(target, podcastEpisodeMaxDurationMs, log);

  return {
    durationMs: calendar.durationMs,
    calendar,
    podcastEpisodeMaxDurationMs,
  };
}

function resolvePodcastEpisodeMaxDurationMs(
  target: TargetPlaylist,
  calendar: CalendarDurationResult | null,
): number | null {
  if (target.podcastEpisodeMaxDurationMode === "NONE") return null;

  if (target.podcastEpisodeMaxDurationMode === "FIXED") {
    const seconds = target.podcastEpisodeMaxDurationSeconds ?? 0;
    if (seconds <= 0) {
      throw new Error(
        `Target "${target.name}" has invalid fixed podcast episode duration`,
      );
    }
    return seconds * 1000;
  }

  if (target.durationMode !== "CALENDAR") {
    throw new Error(
      `Target "${target.name}" uses CALENDAR_MAX_EVENT outside CALENDAR duration mode`,
    );
  }

  if (!calendar || calendar.matchedEvents <= 0 || calendar.maxEventDurationMs <= 0) {
    return null;
  }

  return calendar.maxEventDurationMs;
}

function logPodcastEpisodeMaxDuration(
  target: TargetPlaylist,
  effectiveMaxDurationMs: number | null,
  log: (line: LogLine) => void,
) {
  const configured = target.podcastEpisodeMaxDurationMode;
  const effective =
    effectiveMaxDurationMs === null
      ? "no effective limit"
      : `${Math.round(effectiveMaxDurationMs / 60_000)} min`;

  log({
    level: "INFO",
    message: `Podcast episode duration for "${target.name}": ${configured} → ${effective}`,
    data: {
      mode: configured,
      configuredSeconds: target.podcastEpisodeMaxDurationSeconds,
      effectiveMaxDurationMs,
    },
  });
}

function toRunTarget(
  target: TargetPlaylist,
  durationMs: number,
  maxPodcastDurationMs: number | null,
  durationBlocks?: DurationPlanningBlock[],
): RunTarget {
  const sequencePattern = parseSequencePattern(target.sequencePattern);
  if (target.compositionMode === "SEQUENCE" && sequencePattern.length === 0) {
    throw new Error(`Target "${target.name}" has an invalid sequence composition`);
  }
  return {
    targetPlaylistId: target.id,
    name: target.name,
    priority: target.priority,
    ...(durationBlocks ? { durationBlocks } : {}),
    rules: {
      targetDurationMs: durationMs,
      compositionMode: target.compositionMode,
      podcastPercent: target.podcastPercent,
      sequencePattern,
      maxEpisodesPerProgram: target.maxEpisodesPerProgram,
      maxPodcastDurationMs,
      maxTracksPerArtist: target.maxTracksPerArtist,
      maxTracksPerAlbum: target.maxTracksPerAlbum,
    },
  };
}

type MusicDiversityViolation = {
  targetPlaylistId: string;
  targetName: string;
  uri: string;
  rule: "MISSING_ARTIST_ID" | "MISSING_ALBUM_ID" | "ARTIST_LIMIT" | "ALBUM_LIMIT";
  identity: string | null;
  limit: number | null;
};

function validatePlannedMusicDiversity(
  targetPlaylistId: string,
  targetName: string,
  items: Array<{
    type: "MUSIC" | "PODCAST";
    uri: string;
    primaryArtistId?: string;
    albumId?: string;
  }>,
  maxTracksPerArtist: number | null,
  maxTracksPerAlbum: number | null,
): MusicDiversityViolation[] {
  const artistCounts = new Map<string, number>();
  const albumCounts = new Map<string, number>();
  const violations: MusicDiversityViolation[] = [];

  for (const item of items) {
    if (item.type !== "MUSIC") continue;

    const artistId = item.primaryArtistId?.trim() || null;
    const albumId = item.albumId?.trim() || null;

    if (maxTracksPerArtist !== null) {
      if (!artistId) {
        violations.push({
          targetPlaylistId,
          targetName,
          uri: item.uri,
          rule: "MISSING_ARTIST_ID",
          identity: null,
          limit: maxTracksPerArtist,
        });
      } else {
        const next = (artistCounts.get(artistId) ?? 0) + 1;
        artistCounts.set(artistId, next);
        if (next > maxTracksPerArtist) {
          violations.push({
            targetPlaylistId,
            targetName,
            uri: item.uri,
            rule: "ARTIST_LIMIT",
            identity: artistId,
            limit: maxTracksPerArtist,
          });
        }
      }
    }

    if (maxTracksPerAlbum !== null) {
      if (!albumId) {
        violations.push({
          targetPlaylistId,
          targetName,
          uri: item.uri,
          rule: "MISSING_ALBUM_ID",
          identity: null,
          limit: maxTracksPerAlbum,
        });
      } else {
        const next = (albumCounts.get(albumId) ?? 0) + 1;
        albumCounts.set(albumId, next);
        if (next > maxTracksPerAlbum) {
          violations.push({
            targetPlaylistId,
            targetName,
            uri: item.uri,
            rule: "ALBUM_LIMIT",
            identity: albumId,
            limit: maxTracksPerAlbum,
          });
        }
      }
    }
  }

  return violations;
}

async function ensureSpotifyPlaylist(
  spotify: SpotifyClient,
  target: TargetPlaylist,
): Promise<string> {
  if (target.spotifyPlaylistId) return target.spotifyPlaylistId;
  const playlistId = await spotify.createPlaylist(
    target.name,
    "Generated by Sonoriza",
  );
  await prisma.targetPlaylist.update({
    where: { id: target.id },
    data: { spotifyPlaylistId: playlistId },
  });
  return playlistId;
}

async function finalizeRun(
  runId: string,
  status: RunStatus,
  logs: LogLine[],
  summary: Record<string, unknown>,
  error?: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const terminalized = await tx.generationRun.updateMany({
      where: {
        id: runId,
        status: "RUNNING",
      },
      data: {
        status,
        finishedAt: new Date(),
        error: error ?? null,
        summary: summary as object,
      },
    });

    // #435 Gate 3C: a stale scheduler attempt may already have terminalized this
    // GenerationRun. Never let a late promise overwrite that historical result.
    if (terminalized.count !== 1) return;

    if (logs.length > 0) {
      await tx.generationLog.createMany({
        data: logs.map((line) => ({
          runId,
          level: line.level,
          message: line.message,
          data: line.data === undefined ? undefined : (line.data as object),
        })),
      });
    }
  });
}

function collectionFailureReason(
  failures: SourceCollectionFailureRecord[],
): "QUOTA_EXCEEDED" | "RATE_LIMITED" | "PROVIDER_TIMEOUT" | "SOURCE_UNAVAILABLE" {
  if (failures.some((failure) => failure.errorKind === "QUOTA_EXCEEDED")) {
    return "QUOTA_EXCEEDED";
  }
  if (failures.some((failure) => failure.errorKind === "RATE_LIMITED")) {
    return "RATE_LIMITED";
  }
  if (failures.some((failure) => failure.errorKind === "READ_TIMEOUT")) {
    return "PROVIDER_TIMEOUT";
  }
  return "SOURCE_UNAVAILABLE";
}

function collectionFailureMessage(
  failures: SourceCollectionFailureRecord[],
  simulate: boolean,
): string {
  const reason = collectionFailureReason(failures);
  const prefix = simulate
    ? "Não foi possível concluir a simulação"
    : "A geração foi bloqueada antes de alterar o Spotify";
  const cause =
    reason === "QUOTA_EXCEEDED"
      ? "o Spotify atingiu a quota disponível durante a leitura das fontes"
      : reason === "RATE_LIMITED"
        ? "o Spotify limitou temporariamente a leitura de algumas fontes mesmo após a tentativa controlada de retry"
        : reason === "PROVIDER_TIMEOUT"
          ? "uma leitura do Spotify excedeu o deadline configurado e foi cancelada"
          : "uma ou mais fontes do Spotify não puderam ser lidas até o ponto necessário para validar o plano";

  return `${prefix}: ${cause}. Nenhuma configuração foi considerada incorreta e nenhuma playlist do Spotify foi alterada.`;
}

function qualityReason(stats: {
  compositionMode: "PROPORTION" | "SEQUENCE";
  compositionQualityPassed: boolean;
  sequenceQualityPassed: boolean | null;
  sequenceUnfilledSlots: number;
  sequenceStopReason: string | null;
  requestedPodcastPercent: number;
  actualPodcastPercent: number;
  podcastShortfallMs: number;
  musicShortfallMs: number;
  poolExhausted: boolean;
  mixDeviationPoints: number;
  artistLimitRejectedCount: number;
  albumLimitRejectedCount: number;
  missingArtistIdentityRejectedCount: number;
  missingAlbumIdentityRejectedCount: number;
}): string {
  if (stats.compositionMode === "SEQUENCE") {
    if (stats.sequenceQualityPassed === false) {
      return "a sequência configurada é inválida e não pode ser aplicada com segurança";
    }
    if (stats.sequenceUnfilledSlots > 0) {
      return `a sequência foi preservada, mas o próximo slot não pôde ser preenchido (${stats.sequenceStopReason ?? "sem candidato"})`;
    }
    return "a sequência configurada foi preservada";
  }
  if (stats.poolExhausted) {
    const diversityRejected =
      stats.artistLimitRejectedCount +
      stats.albumLimitRejectedCount +
      stats.missingArtistIdentityRejectedCount +
      stats.missingAlbumIdentityRejectedCount;
    return diversityRejected > 0
      ? `o pool elegível terminou antes de preencher a duração após ${diversityRejected} rejeições de diversidade musical`
      : "as fontes elegíveis terminaram antes de preencher a duração planejada";
  }
  if (stats.podcastShortfallMs > 0) {
    return `a meta de ${stats.requestedPodcastPercent}% de podcast ficou em ${stats.actualPodcastPercent}% após aplicar fontes, duração máxima e limites por programa`;
  }
  if (stats.musicShortfallMs > 0) {
    return `a parcela de música ficou abaixo da regra; o plano terminou com ${stats.actualPodcastPercent}% de podcast`;
  }
  return `a composição desviou ${stats.mixDeviationPoints} pontos percentuais da regra`;
}

/**
 * D.13: rewrite only tracks/episodes around the opaque book. Never PUT. The
 * playlist is re-read afterwards; any protected item lost or a managed order
 * that differs from the plan fails the run loudly (cannot be undone remotely).
 */
async function writeAroundAudiobook(
  writer: SpotifyClient,
  input: {
    userId: string;
    playlistId: string;
    finalUris: string[];
    targetSummary: Record<string, unknown>;
  },
): Promise<string | null> {
  const before = await writer.getTargetPlaylistState(input.playlistId);
  const plan = planPreservingRewrite(before, input.finalUris);
  if (plan.blockedReason) {
    throw new Error(`AUDIOBOOK_D13_BLOCKED_${plan.blockedReason}`);
  }
  let snapshot: string | null = before.snapshotId;
  await runWithAudiobookPreservingPermit(
    { userId: input.userId, spotifyPlaylistId: input.playlistId },
    async () => {
      if (plan.removeUris.length > 0) {
        snapshot = await writer.removePlaylistItems(
          input.playlistId,
          plan.removeUris,
          before.snapshotId,
        );
      }
      if (input.finalUris.length > 0) {
        snapshot = (await writer.appendPlaylistItems(input.playlistId, input.finalUris)) ?? snapshot;
      }
    },
  );
  const after = await writer.getTargetPlaylistState(input.playlistId);
  const verification = verifyPreservingRewrite(plan, after, input.finalUris);
  input.targetSummary.audiobookPreservingWrite = {
    removedCount: plan.removeUris.length,
    appendedCount: input.finalUris.length,
    ...verification,
  };
  if (!verification.ok) {
    throw new Error(
      verification.protectedAfter < verification.protectedBefore
        ? "AUDIOBOOK_D13_PROTECTED_ITEM_MISSING_AFTER_WRITE: confira o audiolivro na playlist do Spotify."
        : "AUDIOBOOK_D13_MANAGED_ORDER_MISMATCH_AFTER_WRITE",
    );
  }
  return after.snapshotId ?? snapshot;
}

function mergeSpotifyMetrics(
  left: SpotifyRequestMetrics | null,
  right: SpotifyRequestMetrics | null,
): SpotifyRequestMetrics | null {
  if (!left && !right) return null;
  const empty: SpotifyRequestMetrics = {
    totalCalls: 0,
    callsByOperation: {},
    rateLimitedCount: 0,
    quotaExceededCount: 0,
    retries: 0,
    retryWaitMs: 0,
    circuitOpenSkips: 0,
    cacheHits: 0,
    cacheMisses: 0,
    memoizedReadHits: 0,
    sourceReads: {},
  };
  const a = left ?? empty;
  const b = right ?? empty;
  const sourceKeys = new Set([
    ...Object.keys(a.sourceReads),
    ...Object.keys(b.sourceReads),
  ]);

  return {
    totalCalls: a.totalCalls + b.totalCalls,
    callsByOperation: mergeNumberRecords(a.callsByOperation, b.callsByOperation),
    rateLimitedCount: a.rateLimitedCount + b.rateLimitedCount,
    quotaExceededCount: a.quotaExceededCount + b.quotaExceededCount,
    retries: a.retries + b.retries,
    retryWaitMs: a.retryWaitMs + b.retryWaitMs,
    circuitOpenSkips: a.circuitOpenSkips + b.circuitOpenSkips,
    cacheHits: a.cacheHits + b.cacheHits,
    cacheMisses: a.cacheMisses + b.cacheMisses,
    memoizedReadHits: a.memoizedReadHits + b.memoizedReadHits,
    sourceReads: Object.fromEntries(
      [...sourceKeys].map((key) => {
        const x = a.sourceReads[key];
        const y = b.sourceReads[key];
        return [
          key,
          {
            pagesRead: (x?.pagesRead ?? 0) + (y?.pagesRead ?? 0),
            cacheHits: (x?.cacheHits ?? 0) + (y?.cacheHits ?? 0),
            cacheMisses: (x?.cacheMisses ?? 0) + (y?.cacheMisses ?? 0),
            snapshotUnchanged:
              (x?.snapshotUnchanged ?? 0) + (y?.snapshotUnchanged ?? 0),
            snapshotChanged:
              (x?.snapshotChanged ?? 0) + (y?.snapshotChanged ?? 0),
            memoizedHits: (x?.memoizedHits ?? 0) + (y?.memoizedHits ?? 0),
            cacheWrites: (x?.cacheWrites ?? 0) + (y?.cacheWrites ?? 0),
            cacheWriteFailures:
              (x?.cacheWriteFailures ?? 0) + (y?.cacheWriteFailures ?? 0),
          },
        ];
      }),
    ),
  };
}

function mergeNumberRecords(
  left: Record<string, number>,
  right: Record<string, number>,
): Record<string, number> {
  const out = { ...left };
  for (const [key, value] of Object.entries(right)) {
    out[key] = (out[key] ?? 0) + value;
  }
  return out;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
