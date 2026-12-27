import { Directory, File, Paths } from 'expo-file-system';

import { isAppError, isAppErrorDelivery } from '../domain/errors';
import type { FlowAudioInput } from '../flows/types';
import { reportError } from '../observability/errorReporting';

/**
 * One recording that could not be turned into text is kept on the device so the user can decide
 * what happens to it. Retention is bounded three ways: a single slot, the 3 minute recording cap,
 * and this age limit. The file lives in the app's private cache directory, which is excluded from
 * device backups, and it is deleted as soon as it is transcribed, discarded, or too old.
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
  | { readonly status: 'unavailable' };

export type RecordedAudioSendOutcome =
  | { readonly status: 'sent' }
  | { readonly status: 'retained'; readonly error: unknown }
  | { readonly status: 'failed'; readonly error: unknown };

export type PendingRecordingSender = (audio: FlowAudioInput) => Promise<void>;

export type PendingRecordingStore = {
  readonly getState: () => PendingRecordingState;
  readonly subscribe: (listener: () => void) => () => void;
  /** Launch sweep: restores one valid retained recording and deletes anything else. */
  readonly restore: () => void;
  /** Deletes the retained recording once it is older than the retention limit. */
  readonly enforceRetention: () => void;
  /** Takes ownership of a recorded file. Returns false when it could not be kept. */
  readonly retain: (
    audio: FlowAudioInput,
    details: {
      readonly origin: PendingRecordingOrigin;
      readonly reason: PendingRecordingReason;
      readonly message?: string;
    },
  ) => Promise<boolean>;
  /** First send of a just-recorded clip. A failed clip is retained instead of deleted. */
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
  let isRetaining = false;
  let hasRestored = false;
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
      return true;
    } catch (error) {
      reportError(error, operation);
      return false;
    }
  }

  // Metadata holds fixed enums and numbers only: no transcript, language, key, or file path.
  function persist(pending: PendingRecording, operation: string) {
    const metadata: StoredMetadata = {
      version: METADATA_VERSION,
      origin: pending.origin,
      reason: pending.reason,
      retainedAt: pending.retainedAt,
      ...(pending.durationMs !== undefined ? { durationMs: pending.durationMs } : {}),
    };

    try {
      fileSystem.writeMetadata(JSON.stringify(metadata));
    } catch (error) {
      // Without metadata the next launch sweep deletes the audio, which is the private outcome.
      reportError(error, operation);
    }
  }

  async function retain(
    audio: FlowAudioInput,
    details: {
      readonly origin: PendingRecordingOrigin;
      readonly reason: PendingRecordingReason;
      readonly message?: string;
    },
  ): Promise<boolean> {
    // One slot: a retained recording is only ever removed by success, discard, or expiry.
    if (state.pending || isRetaining || !audio.uri) {
      return false;
    }

    isRetaining = true;

    try {
      await fileSystem.moveAudioIntoPlace(audio.uri);
    } catch (error) {
      reportError(error, 'pendingRecordingStore.retain');
      deleteFiles('pendingRecordingStore.retainCleanup');
      isRetaining = false;
      return false;
    }

    const retainedAt = now();
    const pending: PendingRecording = {
      origin: details.origin,
      reason: details.reason,
      retainedAt,
      expiresAt: retainedAt + PENDING_RECORDING_MAX_AGE_MS,
      ...(audio.durationMs !== undefined ? { durationMs: audio.durationMs } : {}),
      ...(details.message ? { message: details.message } : {}),
    };

    persist(pending, 'pendingRecordingStore.retainMetadata');
    isRetaining = false;
    setState({ ...state, pending });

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
      if (hasRestored || state.pending || state.sendingOrigin || isRetaining) {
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

      // Expired, incomplete, unreadable, or unknown files are never kept.
      deleteFiles('pendingRecordingStore.restoreCleanup');
    },
    enforceRetention() {
      if (!state.pending || state.sendingOrigin || !isExpired(state.pending)) {
        return;
      }

      if (deleteFiles('pendingRecordingStore.enforceRetention')) {
        setState({ ...state, pending: null });
      }
    },
    retain,
    async sendRecorded(audio, { origin, send, shouldRetain = () => true }) {
      const ownsSendingFlag = !state.sendingOrigin;

      if (ownsSendingFlag) {
        setState({ ...state, sendingOrigin: origin });
      }

      try {
        try {
          await send(audio);
        } catch (error) {
          reportError(error, 'pendingRecordingStore.sendRecorded');

          if (!shouldRetain(error)) {
            return { status: 'failed', error };
          }

          const wasRetained = await retain(audio, {
            origin,
            reason: classifySendFailure(error),
            message: getDisplayMessage(error),
          });

          return { status: wasRetained ? 'retained' : 'failed', error };
        }

        return { status: 'sent' };
      } finally {
        if (ownsSendingFlag) {
          setState({ ...state, sendingOrigin: null });
        }
      }
    },
    async sendPending(send) {
      const startingPending = state.pending;

      // One send at a time, across every screen instance.
      if (!startingPending || state.sendingOrigin || isRetaining) {
        return { status: 'unavailable' };
      }

      if (isExpired(startingPending)) {
        if (deleteFiles('pendingRecordingStore.enforceRetention')) {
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
          deleteFiles('pendingRecordingStore.readAudioCleanup');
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
        persist(inFlight, 'pendingRecordingStore.markInFlight');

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
        deleteFiles('pendingRecordingStore.deleteSent');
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

      if (!deleteFiles('pendingRecordingStore.discard')) {
        return false;
      }

      setState({ ...state, pending: null });

      return true;
    },
  };
}
