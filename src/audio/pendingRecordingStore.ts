import { Directory, File, Paths } from 'expo-file-system';

import {
  createAppError,
  isAppError,
  isAppErrorDelivery,
  type AppError,
} from '../domain/errors';
import type { FlowAudioInput } from '../flows/types';
import { reportError } from '../observability/errorReporting';

/**
 * One recording that could not be turned into text is kept on the device so the user can decide
 * what happens to it. Retention is bounded three ways: a single slot, the 3 minute recording cap,
 * and this age limit. The file lives in the app's private cache directory, which is excluded from
 * device backups, and it is deleted as soon as it is transcribed, discarded, or too old.
 *
 * A recording is moved into the slot before its first request leaves the device, marked
 * `uncertain`. If the app dies mid-request, the next launch finds it and warns that sending it
 * again may be charged twice, instead of losing it or presenting it as never sent.
 */
export const PENDING_RECORDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const PENDING_RECORDING_MAX_AGE_LABEL = '24 hours';

const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const METADATA_VERSION = 1;
const PENDING_DIRECTORY_NAME = 'saycopy-pending-recording';
const PENDING_AUDIO_FILE_NAME = 'recording.m4a';
const PENDING_METADATA_FILE_NAME = 'recording.json';

export const PENDING_RECORDING_ORIGINS = ['transcribe', 'translate'] as const;

export type PendingRecordingOrigin = (typeof PENDING_RECORDING_ORIGINS)[number];

/**
 * Why the recording is waiting:
 * - `interrupted`: recording stopped (app left the foreground, tab changed) and was never sent.
 * - `not_sent`: the attempt failed before any request left the device.
 * - `rejected`: OpenRouter refused the request, so it did no work.
 * - `uncertain`: a request was sent and nobody knows whether OpenRouter completed it. Sending the
 *   recording again may be billed a second time, so it only happens when the user asks.
 */
export const PENDING_RECORDING_REASONS = [
  'interrupted',
  'not_sent',
  'rejected',
  'uncertain',
] as const;

export type PendingRecordingReason = (typeof PENDING_RECORDING_REASONS)[number];

export type PendingRecording = {
  readonly origin: PendingRecordingOrigin;
  readonly reason: PendingRecordingReason;
  readonly durationMs?: number;
  readonly retainedAt: number;
  readonly expiresAt: number;
  /** App-authored failure text for this session only. It is never written to disk. */
  readonly message?: string;
};

export type PendingRecordingState = {
  readonly pending: PendingRecording | null;
  /**
   * Which tab's recording is being sent right now, if any. It stays set after the screen that
   * started the send closes, so a second send can never start alongside it.
   */
  readonly sendingOrigin: PendingRecordingOrigin | null;
};

export const EMPTY_PENDING_RECORDING_STATE: PendingRecordingState = {
  pending: null,
  sendingOrigin: null,
};

export type PendingRecordingSendOutcome =
  | { readonly status: 'sent' }
  | { readonly status: 'failed'; readonly error: unknown }
  /** The recording could not be marked as in flight, so no request was made. */
  | { readonly status: 'not_started' }
  | { readonly status: 'unavailable' };

/** A recorded file that has not been read into memory. */
export type RecordedFile = {
  readonly uri?: string;
  readonly durationMs?: number;
};

export type RecordedAudioSendOutcome =
  | { readonly status: 'sent' }
  /** The recording is kept on the device and offered on the kept-recording card. */
  | { readonly status: 'retained'; readonly error: unknown }
  /** The recording is not kept. `error` says why; its `delivery` says whether anything was sent. */
  | { readonly status: 'failed'; readonly error: unknown };

/** Shown on the kept-recording card, followed by "Nothing was sent to OpenRouter." */
export const RECORDING_NOT_READY_MESSAGE = 'Could not get the recording ready to send.';

/** Shown when a recording could not be stored at all, so it was neither sent nor kept. */
export const RECORDING_NOT_STORED_MESSAGE =
  'Could not store the recording on this device, so nothing was sent to OpenRouter. Check that your phone has free storage, then record again.';

/** Shown if a recording finishes while another one is still waiting for a decision. */
export const RECORDING_SLOT_OCCUPIED_MESSAGE =
  'Another recording is waiting on this device, so this one was not sent. Send or discard the waiting recording, then record again.';

export type PendingRecordingSender = (audio: FlowAudioInput) => Promise<void>;

export type PendingRecordingStore = {
  readonly getState: () => PendingRecordingState;
  readonly subscribe: (listener: () => void) => () => void;
  /** Launch sweep: restores one valid retained recording and deletes anything else. */
  readonly restore: () => void;
  /** Deletes the retained recording once it is older than the retention limit. */
  readonly enforceRetention: () => void;
  /** Time left before the retained recording must be deleted, or null when nothing is kept. */
  readonly getMsUntilExpiry: () => number | null;
  /** Takes ownership of a recorded file. Returns false when it could not be kept. */
  readonly retain: (
    recording: RecordedFile,
    details: {
      readonly origin: PendingRecordingOrigin;
      readonly reason: PendingRecordingReason;
      readonly message?: string;
    },
  ) => Promise<boolean>;
  /**
   * First send of a just-recorded clip. The clip is moved into the slot and marked as possibly
   * sent before `send` runs, and deleted when it succeeds; a failed clip stays there instead of
   * being deleted. If the clip cannot be stored and marked first, `send` is never called.
   */
  readonly sendRecorded: (
    audio: FlowAudioInput,
    options: {
      readonly origin: PendingRecordingOrigin;
      readonly send: PendingRecordingSender;
      readonly shouldRetain?: (error: unknown) => boolean;
    },
  ) => Promise<RecordedAudioSendOutcome>;
  /** User-requested send of the retained recording. Deletes it on success. */
  readonly sendPending: (send: PendingRecordingSender) => Promise<PendingRecordingSendOutcome>;
  /** User-requested deletion. Returns false when the file could not be deleted. */
  readonly discard: () => boolean;
};

export type PendingRecordingFileSystem = {
  readonly audioExists: () => boolean;
  readonly deleteAll: () => void;
  readonly getAudioUri: () => string;
  readonly moveAudioIntoPlace: (sourceUri: string) => Promise<void>;
  readonly readAudioBase64: () => Promise<string>;
  readonly readMetadata: () => string | null;
  readonly writeMetadata: (json: string) => void;
};

type StoredMetadata = {
  readonly version: typeof METADATA_VERSION;
  readonly origin: PendingRecordingOrigin;
  readonly reason: PendingRecordingReason;
  readonly retainedAt: number;
  readonly durationMs?: number;
};

/**
 * Written over the metadata when files that should be gone could not be deleted. It names no
 * origin or reason, so the launch sweep treats the slot as invalid and deletes it instead of
 * offering an already-handled recording again.
 */
const REMOVED_MARKER = JSON.stringify({ version: METADATA_VERSION, status: 'removed' });

const ORIGIN_SET: ReadonlySet<string> = new Set(PENDING_RECORDING_ORIGINS);
const REASON_SET: ReadonlySet<string> = new Set(PENDING_RECORDING_REASONS);

export function createExpoPendingRecordingFileSystem(): PendingRecordingFileSystem {
  // Locations are rebuilt from Paths.cache on every call because the app container path can
  // change between launches; an absolute path is never persisted.
  const getDirectory = () => new Directory(Paths.cache, PENDING_DIRECTORY_NAME);
  const getAudioFile = () => new File(getDirectory(), PENDING_AUDIO_FILE_NAME);
  const getMetadataFile = () => new File(getDirectory(), PENDING_METADATA_FILE_NAME);

  function deleteAll() {
    const directory = getDirectory();

    if (directory.exists) {
      directory.delete();
    }
  }

  return {
    audioExists: () => getAudioFile().exists,
    deleteAll,
    getAudioUri: () => getAudioFile().uri,
    async moveAudioIntoPlace(sourceUri) {
      deleteAll();
      getDirectory().create({ idempotent: true, intermediates: true });
      await new File(sourceUri).move(getAudioFile(), { overwrite: true });
    },
    readAudioBase64: () => getAudioFile().base64(),
    readMetadata() {
      const metadataFile = getMetadataFile();

      return metadataFile.exists ? metadataFile.textSync() : null;
    },
    writeMetadata(json) {
      const metadataFile = getMetadataFile();

      if (!metadataFile.exists) {
        metadataFile.create({ intermediates: true });
      }

      metadataFile.write(json);
    },
  };
}

/** Maps a failed send onto what is known about the request. Unknown failures stay uncertain. */
export function classifySendFailure(error: unknown): PendingRecordingReason {
  if (isAppError(error) && isAppErrorDelivery(error.delivery)) {
    return error.delivery;
  }

  return 'uncertain';
}

// A failure on this device before any request was made. The message is app-authored.
function createNotSentError(message: string): AppError {
  return createAppError('unknown', message, { retryable: false, delivery: 'not_sent' });
}

// Only app-authored messages are shown; arbitrary exception text could carry user content.
function getDisplayMessage(error: unknown): string | undefined {
  return isAppError(error) ? error.message : undefined;
}

function parseMetadata(raw: string, now: number): StoredMetadata | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // The reporter sends only the fixed label, never the parser's message or the file content.
    reportError(error, 'pendingRecordingStore.parseMetadata');
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  const { durationMs, origin, reason, retainedAt, version } = candidate;

  if (
    version !== METADATA_VERSION ||
    typeof origin !== 'string' ||
    !ORIGIN_SET.has(origin) ||
    typeof reason !== 'string' ||
    !REASON_SET.has(reason) ||
    typeof retainedAt !== 'number' ||
    !Number.isFinite(retainedAt) ||
    // A timestamp from the future would stretch retention past the limit, so it is not trusted.
    retainedAt > now + CLOCK_SKEW_TOLERANCE_MS
  ) {
    return null;
  }

  if (
    durationMs !== undefined &&
    (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0)
  ) {
    return null;
  }

  return {
    version: METADATA_VERSION,
    origin: origin as PendingRecordingOrigin,
    reason: reason as PendingRecordingReason,
    retainedAt,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

export function createPendingRecordingStore({
  fileSystem = createExpoPendingRecordingFileSystem(),
  now = () => Date.now(),
}: {
  readonly fileSystem?: PendingRecordingFileSystem;
  readonly now?: () => number;
} = {}): PendingRecordingStore {
  let state: PendingRecordingState = EMPTY_PENDING_RECORDING_STATE;
  let isMovingAudio = false;
  let hasRestored = false;
  /** Files that should already be gone but could not be deleted yet. */
  let needsDeletion = false;
  /** The clip whose first send is running. On disk it is already marked `uncertain`. */
  let stagedSend: PendingRecording | null = null;
  const listeners = new Set<() => void>();

  function setState(nextState: PendingRecordingState) {
    state = nextState;
    listeners.forEach((listener) => listener());
  }

  function isExpired(pending: PendingRecording) {
    return now() >= pending.expiresAt;
  }

  function deleteFiles(operation: string): boolean {
    try {
      fileSystem.deleteAll();
      needsDeletion = false;
      return true;
    } catch (error) {
      reportError(error, operation);
      return false;
    }
  }

  /**
   * Deletes a recording that must no longer be offered. When the files resist deletion, the
   * metadata is replaced with a marker so the next launch removes them rather than restoring
   * them, and deletion is tried again on the next retention check.
   */
  function removeFiles(operation: string): boolean {
    if (deleteFiles(operation)) {
      return true;
    }

    needsDeletion = true;

    try {
      fileSystem.writeMetadata(REMOVED_MARKER);
    } catch (error) {
      reportError(error, 'pendingRecordingStore.markRemoved');
    }

    return false;
  }

  // Metadata holds fixed enums and numbers only: no transcript, language, key, or file path.
  function persist(pending: PendingRecording, operation: string): boolean {
    const metadata: StoredMetadata = {
      version: METADATA_VERSION,
      origin: pending.origin,
      reason: pending.reason,
      retainedAt: pending.retainedAt,
      ...(pending.durationMs !== undefined ? { durationMs: pending.durationMs } : {}),
    };

    try {
      fileSystem.writeMetadata(JSON.stringify(metadata));
      return true;
    } catch (error) {
      // Without metadata the next launch sweep deletes the audio, which is the private outcome.
      reportError(error, operation);
      return false;
    }
  }

  function isSlotBusy() {
    return isMovingAudio || stagedSend !== null || state.sendingOrigin !== null;
  }

  /** Moves a recorded file into the slot and writes its metadata. Null when the move failed. */
  async function moveIntoSlot(
    recording: RecordedFile,
    details: {
      readonly origin: PendingRecordingOrigin;
      readonly reason: PendingRecordingReason;
      readonly message?: string;
    },
    operations: { readonly move: string; readonly cleanup: string; readonly metadata: string },
  ): Promise<{ readonly pending: PendingRecording; readonly isDurable: boolean } | null> {
    if (!recording.uri) {
      return null;
    }

    isMovingAudio = true;

    try {
      await fileSystem.moveAudioIntoPlace(recording.uri);
    } catch (error) {
      reportError(error, operations.move);
      // Anything a failed move left behind must not be restored at the next launch.
      removeFiles(operations.cleanup);
      isMovingAudio = false;
      return null;
    }

    // The slot now holds this recording, so nothing older is waiting to be deleted.
    needsDeletion = false;
    const retainedAt = now();
    const pending: PendingRecording = {
      origin: details.origin,
      reason: details.reason,
      retainedAt,
      expiresAt: retainedAt + PENDING_RECORDING_MAX_AGE_MS,
      ...(recording.durationMs !== undefined ? { durationMs: recording.durationMs } : {}),
      ...(details.message ? { message: details.message } : {}),
    };

    const isDurable = persist(pending, operations.metadata);
    isMovingAudio = false;

    return { pending, isDurable };
  }

  async function retain(
    recording: RecordedFile,
    details: {
      readonly origin: PendingRecordingOrigin;
      readonly reason: PendingRecordingReason;
      readonly message?: string;
    },
  ): Promise<boolean> {
    // One slot: a retained recording is only ever removed by success, discard, or expiry.
    if (state.pending || isSlotBusy()) {
      return false;
    }

    const kept = await moveIntoSlot(recording, details, {
      move: 'pendingRecordingStore.retain',
      cleanup: 'pendingRecordingStore.retainCleanup',
      metadata: 'pendingRecordingStore.retainMetadata',
    });

    if (!kept) {
      return false;
    }

    // Nothing was sent, so a recording whose note could not be written is still offered for
    // this session. Without the note, the next launch sweep deletes it.
    setState({ ...state, pending: kept.pending });

    return true;
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    restore() {
      if (hasRestored || state.pending || isSlotBusy()) {
        return;
      }

      hasRestored = true;

      try {
        const raw = fileSystem.readMetadata();
        const metadata = raw === null ? null : parseMetadata(raw, now());

        if (metadata && fileSystem.audioExists()) {
          const pending: PendingRecording = {
            origin: metadata.origin,
            reason: metadata.reason,
            retainedAt: metadata.retainedAt,
            expiresAt: metadata.retainedAt + PENDING_RECORDING_MAX_AGE_MS,
            ...(metadata.durationMs !== undefined ? { durationMs: metadata.durationMs } : {}),
          };

          if (!isExpired(pending)) {
            setState({ ...state, pending });
            return;
          }
        }
      } catch (error) {
        reportError(error, 'pendingRecordingStore.restore');
      }

      // Expired, incomplete, unreadable, removed, or unknown files are never kept.
      removeFiles('pendingRecordingStore.restoreCleanup');
    },
    enforceRetention() {
      if (isSlotBusy()) {
        return;
      }

      if (!state.pending) {
        if (needsDeletion) {
          // Files left behind by an earlier failed deletion get another attempt.
          deleteFiles('pendingRecordingStore.retryDeletion');
        }

        return;
      }

      if (!isExpired(state.pending)) {
        return;
      }

      if (removeFiles('pendingRecordingStore.enforceRetention')) {
        setState({ ...state, pending: null });
      }
    },
    getMsUntilExpiry() {
      return state.pending ? Math.max(0, state.pending.expiresAt - now()) : null;
    },
    retain,
    async sendRecorded(audio, { origin, send, shouldRetain = () => true }) {
      // One send at a time, across every screen instance. A second one never starts alongside.
      if (isSlotBusy()) {
        const error = new Error('Another recording is already being sent.');
        reportError(error, 'pendingRecordingStore.sendRecordedBusy');

        return { status: 'failed', error };
      }

      setState({ ...state, sendingOrigin: origin });

      try {
        // Fail closed: the request is made only after the recording is on the device and
        // durably marked as possibly sent. Otherwise a crash mid-flight could lose the
        // recording, or hide that it may already have been processed and charged.
        if (state.pending) {
          // One slot, and a kept recording is never overwritten.
          const error = createNotSentError(RECORDING_SLOT_OCCUPIED_MESSAGE);
          reportError(error, 'pendingRecordingStore.sendRecordedOccupied');

          return { status: 'failed', error };
        }

        const staging = await moveIntoSlot(
          audio,
          { origin, reason: 'uncertain' },
          {
            move: 'pendingRecordingStore.stage',
            cleanup: 'pendingRecordingStore.stageCleanup',
            metadata: 'pendingRecordingStore.stageMetadata',
          },
        );

        if (!staging) {
          // The recording never reached the kept-recording folder. The only other place it
          // could stay is the recorder's temporary file, which the 24 hour limit and the launch
          // sweep cannot reach, so it is not kept: the caller deletes it and tells the user.
          const error = createNotSentError(RECORDING_NOT_STORED_MESSAGE);
          reportError(error, 'pendingRecordingStore.sendRecordedNotStaged');

          return { status: 'failed', error };
        }

        if (!staging.isDurable) {
          // The audio is in place but its note is not. Nothing was sent, so it is offered as
          // unsent; one more attempt is made to write that down so it can outlive a restart.
          const error = createNotSentError(RECORDING_NOT_READY_MESSAGE);
          reportError(error, 'pendingRecordingStore.sendRecordedNotMarked');
          const unsent: PendingRecording = {
            ...staging.pending,
            reason: 'not_sent',
            message: RECORDING_NOT_READY_MESSAGE,
          };
          persist(unsent, 'pendingRecordingStore.stageUnsentMetadata');
          setState({ ...state, pending: unsent });

          return { status: 'retained', error };
        }

        const staged = staging.pending;
        stagedSend = staged;

        try {
          await send({ ...audio, uri: fileSystem.getAudioUri() });
        } catch (error) {
          reportError(error, 'pendingRecordingStore.sendRecorded');

          if (!shouldRetain(error)) {
            // The user cancelled on purpose, so the staged copy goes too.
            removeFiles('pendingRecordingStore.deleteCancelled');

            return { status: 'failed', error };
          }

          const message = getDisplayMessage(error);
          const failed: PendingRecording = {
            ...staged,
            reason: classifySendFailure(error),
            ...(message ? { message } : {}),
          };
          // If this write fails the disk keeps saying `uncertain`, which is the safe reading.
          persist(failed, 'pendingRecordingStore.markFailed');
          stagedSend = null;
          setState({ ...state, pending: failed });

          return { status: 'retained', error };
        }

        // Sent: the recording must not stay offered, even if the file resists deletion.
        removeFiles('pendingRecordingStore.deleteSent');

        return { status: 'sent' };
      } finally {
        stagedSend = null;
        setState({ ...state, sendingOrigin: null });
      }
    },
    async sendPending(send) {
      const startingPending = state.pending;

      // One send at a time, across every screen instance.
      if (!startingPending || isSlotBusy()) {
        return { status: 'unavailable' };
      }

      if (isExpired(startingPending)) {
        if (removeFiles('pendingRecordingStore.enforceRetention')) {
          setState({ ...state, pending: null });
        }

        return { status: 'unavailable' };
      }

      setState({ ...state, sendingOrigin: startingPending.origin });

      try {
        let base64Audio: string;

        try {
          base64Audio = await fileSystem.readAudioBase64();
        } catch (error) {
          // The retained file is gone or unreadable, so there is nothing left to offer.
          reportError(error, 'pendingRecordingStore.readAudio');
          removeFiles('pendingRecordingStore.readAudioCleanup');
          setState({ ...state, pending: null });

          return { status: 'unavailable' };
        }

        // Written before the request: if the app dies mid-flight, the next launch must not
        // present this recording as safe to send again.
        const inFlight: PendingRecording = {
          origin: startingPending.origin,
          reason: 'uncertain',
          retainedAt: startingPending.retainedAt,
          expiresAt: startingPending.expiresAt,
          ...(startingPending.durationMs !== undefined
            ? { durationMs: startingPending.durationMs }
            : {}),
        };
        if (!persist(inFlight, 'pendingRecordingStore.markInFlight')) {
          // Fail closed: sending now could leave the disk claiming nothing was ever sent.
          return { status: 'not_started' };
        }

        try {
          await send({
            uri: fileSystem.getAudioUri(),
            base64Audio,
            format: 'm4a',
            ...(startingPending.durationMs !== undefined
              ? { durationMs: startingPending.durationMs }
              : {}),
          });
        } catch (error) {
          reportError(error, 'pendingRecordingStore.sendPending');

          const message = getDisplayMessage(error);
          const failed: PendingRecording = {
            ...inFlight,
            reason: classifySendFailure(error),
            ...(message ? { message } : {}),
          };
          persist(failed, 'pendingRecordingStore.markFailed');
          setState({ ...state, pending: failed });

          return { status: 'failed', error };
        }

        // Sent: the recording must not stay offered, even if the file resists deletion.
        removeFiles('pendingRecordingStore.deleteSent');
        setState({ ...state, pending: null });

        return { status: 'sent' };
      } finally {
        setState({ ...state, sendingOrigin: null });
      }
    },
    discard() {
      if (!state.pending || state.sendingOrigin) {
        return false;
      }

      // On failure the card stays so the user can try again; the marker makes sure the next
      // launch deletes the recording they asked to discard instead of offering it again.
      if (!removeFiles('pendingRecordingStore.discard')) {
        return false;
      }

      setState({ ...state, pending: null });

      return true;
    },
  };
}
