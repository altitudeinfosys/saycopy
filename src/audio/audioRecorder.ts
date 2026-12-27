import { reportError } from '../observability/errorReporting';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync as requestExpoRecordingPermissionsAsync,
  setAudioModeAsync as setExpoAudioModeAsync,
  useAudioRecorder,
  type AudioRecorder as ExpoAudioRecorder,
  type RecordingOptions,
} from 'expo-audio';
import { File } from 'expo-file-system';
import { useMemo } from 'react';

import type { FlowAudioInput } from '../flows/types';
import {
  createTemporaryAudioFileCleanup,
  type TemporaryAudioFileCleanup,
  type TemporaryAudioFileReference,
} from './fileCleanup';

export const MAX_RECORDING_DURATION_MS = 180_000;

export const MAX_RECORDING_DURATION_LABEL = '3 min max';

// Speech models resample to 16 kHz mono, so recording at music quality only inflates the upload.
export const SPEECH_RECORDING_OPTIONS: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  sampleRate: 16_000,
  numberOfChannels: 1,
  bitRate: 32_000,
  web: {
    ...RecordingPresets.HIGH_QUALITY.web,
    bitsPerSecond: 32_000,
  },
};

export type AudioRecordingStatus =
  | 'idle'
  | 'requesting_permission'
  | 'recording'
  | 'stopping'
  | 'stopped'
  | 'processing'
  | 'failed';

export type AudioRecordingStopReason = 'manual' | 'max_duration';

export type AudioRecordingState =
  | {
      readonly status: 'idle' | 'requesting_permission' | 'recording' | 'stopping';
    }
  | {
      readonly audio?: FlowAudioInput;
      readonly stopReason?: AudioRecordingStopReason;
      readonly status: 'stopped' | 'processing';
    }
  | {
      readonly error: unknown;
      readonly status: 'failed';
    };

export type AudioRecorderErrorCode =
  | 'permission_denied'
  | 'recording_unavailable'
  | 'recording_not_started';

export class AudioRecorderError extends Error {
  readonly code: AudioRecorderErrorCode;

  constructor(code: AudioRecorderErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.code = code;
    this.name = 'AudioRecorderError';
    this.cause = options?.cause;
  }
}

export type NativeAudioRecordingStopResult = {
  readonly durationMs?: number;
  readonly uri?: string | null;
};

export type NativeAudioRecordingSession = {
  readonly stop: () => Promise<NativeAudioRecordingStopResult>;
  readonly getTemporaryFileReference?: () => TemporaryAudioFileReference;
};

export type AudioRecorderNativeAdapter = {
  readonly requestRecordingPermission: () => Promise<{ readonly granted: boolean }>;
  readonly startRecording: () => Promise<NativeAudioRecordingSession>;
};

export type AudioFileReader = {
  readonly readBase64: (uri: string) => Promise<string>;
};

export type AudioRecordingControllerTimer = {
  readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  readonly setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
};

export type AudioRecordingStateListener = (state: AudioRecordingState) => void;

/**
 * What a processor did with the recorded file. Returning nothing lets the recorder delete it;
 * `'retained'` means the processor took ownership (for example to offer a retry), so the recorder
 * leaves the file alone. A processor that throws always gets the file deleted.
 */
export type StoppedAudioDisposition = 'retained';

export type StoppedAudioProcessor = (
  audio: FlowAudioInput,
) => Promise<StoppedAudioDisposition | void>;

/** A finished recording that is still only a file: its audio has not been read into memory. */
export type StoppedRecordingFile = {
  readonly uri: string;
  readonly durationMs?: number;
};

export type RecordingInterruptionHandler = (
  recording: StoppedRecordingFile,
) => Promise<StoppedAudioDisposition | void>;

export type AudioRecordingController = {
  readonly cancel: () => Promise<void>;
  readonly getState: () => AudioRecordingState;
  /**
   * Ends a recording that cannot continue (the app left the foreground, its screen closed) and
   * hands the file to `keep` without reading it. Reading up to three minutes of audio into
   * memory only to keep the file would cost time the system may not grant, and a failed read
   * must not delete a recording that is otherwise intact. Does nothing when no recording is
   * waiting; a recording that is already being processed is left alone.
   */
  readonly interrupt: (keep: RecordingInterruptionHandler) => Promise<void>;
  readonly processStoppedAudio: (processor: StoppedAudioProcessor) => Promise<void>;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<FlowAudioInput>;
  readonly subscribe: (listener: AudioRecordingStateListener) => () => void;
};

type ExpoAudioRecorderInstance = Pick<
  ExpoAudioRecorder,
  'getStatus' | 'prepareToRecordAsync' | 'record' | 'stop'
> & {
  readonly uri?: string | null;
};

export type ExpoAudioRecorderAdapterDependencies = {
  readonly recorder: ExpoAudioRecorderInstance;
  readonly requestRecordingPermissionsAsync?: () => Promise<{ readonly granted: boolean }>;
  readonly setAudioModeAsync?: (mode: {
    readonly allowsRecording: boolean;
    readonly playsInSilentMode: boolean;
  }) => Promise<void>;
};

const defaultTimer: AudioRecordingControllerTimer = {
  clearTimeout: (id) => clearTimeout(id),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
};

const expoAudioFileReader: AudioFileReader = {
  async readBase64(uri) {
    return new File(uri).base64();
  },
};

function getAudioReference(audio: FlowAudioInput | TemporaryAudioFileReference | undefined) {
  const reference = audio as TemporaryAudioFileReference | undefined;

  return {
    path: reference?.path,
    uri: reference?.uri,
  };
}

async function cleanupReference(
  temporaryAudio: TemporaryAudioFileCleanup | undefined,
  reference: TemporaryAudioFileReference | undefined,
) {
  try {
    await temporaryAudio?.cleanup(getAudioReference(reference));
  } catch (error) {
    reportError(error, 'audioRecorder.cleanupReference');
    // Temporary-file cleanup is best-effort and must not replace the primary recorder outcome.
  }
}

function normalizeRecordingError(error: unknown) {
  if (error instanceof Error) {
    return error;
  }

  return new AudioRecorderError('recording_unavailable', 'Recording failed.');
}

function createUnavailableNativeRecorder(): AudioRecorderNativeAdapter {
  async function throwUnavailable(): Promise<never> {
    throw new AudioRecorderError(
      'recording_unavailable',
      'Recording is not configured for this screen.',
    );
  }

  return {
    requestRecordingPermission: throwUnavailable,
    startRecording: throwUnavailable,
  };
}

export function createAudioRecordingController({
  audioFileReader = expoAudioFileReader,
  nativeRecorder = createUnavailableNativeRecorder(),
  temporaryAudio = createTemporaryAudioFileCleanup(),
  timer = defaultTimer,
}: {
  readonly audioFileReader?: AudioFileReader;
  readonly nativeRecorder?: AudioRecorderNativeAdapter;
  readonly temporaryAudio?: TemporaryAudioFileCleanup;
  readonly timer?: AudioRecordingControllerTimer;
} = {}): AudioRecordingController {
  let state: AudioRecordingState = { status: 'idle' };
  let session: NativeAudioRecordingSession | undefined;
  let maxDurationTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelPromise: Promise<void> | undefined;
  let interruptPromise: Promise<void> | undefined;
  let processingPromise: Promise<void> | undefined;
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<FlowAudioInput> | undefined;
  let transitionGeneration = 0;
  const listeners = new Set<AudioRecordingStateListener>();

  function emit(nextState: AudioRecordingState) {
    state = nextState;
    listeners.forEach((listener) => listener(state));
  }

  function clearMaxDurationTimer() {
    if (maxDurationTimer) {
      timer.clearTimeout(maxDurationTimer);
      maxDurationTimer = undefined;
    }
  }

  async function stopRecording(stopReason: AudioRecordingStopReason = 'manual') {
    if (cancelPromise) {
      throw new AudioRecorderError('recording_not_started', 'Recording cancellation is in progress.');
    }

    if (stopPromise) {
      return stopPromise;
    }

    if (interruptPromise) {
      throw new AudioRecorderError('recording_not_started', 'Recording was interrupted.');
    }

    if (!session || state.status !== 'recording') {
      throw new AudioRecorderError('recording_not_started', 'No active recording to stop.');
    }

    stopPromise = (async () => {
      const operationGeneration = transitionGeneration;
      const activeSession = session;
      const fallbackReference = activeSession.getTemporaryFileReference?.();
      clearMaxDurationTimer();
      emit({ status: 'stopping' });

      try {
        const stoppedRecording = await activeSession.stop();
        const uri = stoppedRecording.uri ?? fallbackReference?.uri;

        if (!uri) {
          throw new AudioRecorderError('recording_unavailable', 'Recording did not return audio.');
        }

        const audio: FlowAudioInput = {
          uri,
          base64Audio: await audioFileReader.readBase64(uri),
          format: 'm4a',
          ...(stoppedRecording.durationMs !== undefined
            ? { durationMs: stoppedRecording.durationMs }
            : {}),
        };

        session = undefined;
        if (operationGeneration !== transitionGeneration) {
          return audio;
        }

        emit({ audio, status: 'stopped', stopReason });
        return audio;
      } catch (error) {
        reportError(error, 'audioRecorder.stopRecording');
        session = undefined;
        const primaryError = normalizeRecordingError(error);
        await cleanupReference(temporaryAudio, fallbackReference);

        if (operationGeneration === transitionGeneration) {
          emit({ error: primaryError, status: 'failed' });
        }

        throw primaryError;
      } finally {
        stopPromise = undefined;
      }
    })();

    return stopPromise;
  }

  async function cleanupStoppedAudio(audio: FlowAudioInput | undefined) {
    await cleanupReference(temporaryAudio, audio);
  }

  async function stopAndCleanupSession(activeSession: NativeAudioRecordingSession) {
    const fallbackReference = activeSession.getTemporaryFileReference?.();

    try {
      const stoppedRecording = await activeSession.stop();
      await cleanupReference(
        temporaryAudio,
        stoppedRecording.uri ? stoppedRecording : fallbackReference,
      );
    } catch (error) {
      reportError(error, 'audioRecorder.stopAndCleanupSession');
      await cleanupReference(temporaryAudio, fallbackReference);
    }
  }

  async function processStoppedAudio(processor: StoppedAudioProcessor): Promise<void> {
    // A manual stop and the 3 minute timer can both ask to process the same recording. Only
    // the first request runs; the second joins it instead of sending the audio twice.
    if (processingPromise) {
      return processingPromise;
    }

    if (state.status !== 'stopped' || !state.audio) {
      throw new AudioRecorderError('recording_not_started', 'No stopped recording to process.');
    }

    const operationGeneration = transitionGeneration;
    const audio = state.audio;
    const stopReason = state.stopReason;
    emit({ audio, status: 'processing', stopReason });

    const run = (async () => {
      try {
        const disposition = await processor(audio);
        if (operationGeneration !== transitionGeneration) {
          return;
        }

        if (disposition === 'retained') {
          emit({ status: 'idle' });
          return;
        }

        await cleanupStoppedAudio(audio);
        if (operationGeneration !== transitionGeneration) {
          return;
        }

        emit({ status: 'stopped' });
      } catch (error) {
        reportError(error, 'audioRecorder.processStoppedAudio');
        if (operationGeneration !== transitionGeneration) {
          throw error;
        }

        await cleanupStoppedAudio(audio);
        emit({ error, status: 'failed' });
        throw error;
      }
    })();
    const release = () => {
      if (processingPromise === run) {
        processingPromise = undefined;
      }
    };

    processingPromise = run;
    run.then(release, release);

    return run;
  }

  /** Stops the native recorder and hands the file on untouched. */
  async function stopSessionWithoutReading(
    activeSession: NativeAudioRecordingSession,
    keep: RecordingInterruptionHandler,
  ) {
    const operationGeneration = transitionGeneration;
    const fallbackReference = activeSession.getTemporaryFileReference?.();
    clearMaxDurationTimer();
    session = undefined;
    emit({ status: 'stopping' });

    let recording: StoppedRecordingFile;

    try {
      const stoppedRecording = await activeSession.stop();
      const uri = stoppedRecording.uri ?? fallbackReference?.uri;

      if (!uri) {
        throw new AudioRecorderError('recording_unavailable', 'Recording did not return audio.');
      }

      recording = {
        uri,
        ...(stoppedRecording.durationMs !== undefined
          ? { durationMs: stoppedRecording.durationMs }
          : {}),
      };
    } catch (error) {
      reportError(error, 'audioRecorder.interrupt');
      await cleanupReference(temporaryAudio, fallbackReference);

      if (operationGeneration === transitionGeneration) {
        emit({ error: normalizeRecordingError(error), status: 'failed' });
      }

      return;
    }

    if (operationGeneration !== transitionGeneration) {
      // Cancelled while stopping: the user asked for the recording to be deleted.
      await cleanupReference(temporaryAudio, recording);
      return;
    }

    let disposition: StoppedAudioDisposition | void;

    try {
      disposition = await keep(recording);
    } catch (error) {
      reportError(error, 'audioRecorder.interrupt');
      disposition = undefined;
    }

    if (disposition !== 'retained') {
      await cleanupReference(temporaryAudio, recording);
    }

    if (operationGeneration === transitionGeneration) {
      emit({ status: 'idle' });
    }
  }

  function isStartBlocked() {
    return state.status === 'recording' || state.status === 'stopping' || state.status === 'processing';
  }

  return {
    async cancel() {
      if (cancelPromise) {
        return cancelPromise;
      }

      transitionGeneration += 1;
      const cancelGeneration = transitionGeneration;
      clearMaxDurationTimer();
      // A cancelled run no longer stands in for the next recording's processing.
      processingPromise = undefined;

      if (stopPromise) {
        cancelPromise = (async () => {
          try {
            const audio = await stopPromise;
            await cleanupStoppedAudio(audio);
          } catch (error) {
            reportError(error, 'audioRecorder.cancel');
            // The stop path already performs best-effort fallback cleanup.
          } finally {
            session = undefined;
            stopPromise = undefined;

            if (transitionGeneration === cancelGeneration) {
              emit({ status: 'idle' });
            }

            cancelPromise = undefined;
          }
        })();

        return cancelPromise;
      }

      if (state.status === 'recording' && session) {
        const activeSession = session;
        session = undefined;
        emit({ status: 'stopping' });
        cancelPromise = (async () => {
          try {
            await stopAndCleanupSession(activeSession);
          } finally {
            stopPromise = undefined;

            if (transitionGeneration === cancelGeneration) {
              emit({ status: 'idle' });
            }

            cancelPromise = undefined;
          }
        })();

        return cancelPromise;
      }

      if ((state.status === 'stopped' || state.status === 'processing') && state.audio) {
        const audio = state.audio;
        emit({ status: 'stopping' });
        cancelPromise = (async () => {
          try {
            await cleanupStoppedAudio(audio);
          } finally {
            session = undefined;
            stopPromise = undefined;

            if (transitionGeneration === cancelGeneration) {
              emit({ status: 'idle' });
            }

            cancelPromise = undefined;
          }
        })();

        return cancelPromise;
      }

      session = undefined;
      stopPromise = undefined;
      emit({ status: 'idle' });
    },
    getState() {
      return state;
    },
    async interrupt(keep) {
      if (interruptPromise) {
        return interruptPromise;
      }

      if (cancelPromise || processingPromise) {
        return;
      }

      const run = (async () => {
        if (stopPromise) {
          // A normal stop is already reading the audio. Let it finish, then keep its result.
          try {
            await stopPromise;
          } catch (error) {
            // The stop path reported this and cleaned up; nothing is left to keep.
            reportError(error, 'audioRecorder.interrupt');
            return;
          }
        } else if (state.status === 'recording' && session) {
          await stopSessionWithoutReading(session, keep);
          return;
        }

        if (state.status === 'stopped' && state.audio?.uri && !processingPromise) {
          const { durationMs, uri } = state.audio;

          await processStoppedAudio(() =>
            keep({ uri, ...(durationMs !== undefined ? { durationMs } : {}) }),
          );
        }
      })();
      const release = () => {
        if (interruptPromise === run) {
          interruptPromise = undefined;
        }
      };

      interruptPromise = run;
      run.then(release, release);

      return run;
    },
    processStoppedAudio,
    async start() {
      if (startPromise) {
        return startPromise;
      }

      if (isStartBlocked()) {
        return;
      }

      startPromise = (async () => {
        try {
          const operationGeneration = transitionGeneration;
          clearMaxDurationTimer();

          if (state.status === 'stopped' && state.audio) {
            await cleanupStoppedAudio(state.audio);
          }

          if (operationGeneration !== transitionGeneration || isStartBlocked()) {
            return;
          }

          emit({ status: 'requesting_permission' });

          try {
            const permission = await nativeRecorder.requestRecordingPermission();

            if (!permission.granted) {
              throw new AudioRecorderError(
                'permission_denied',
                'Microphone permission is required to record.',
              );
            }

            const startedSession = await nativeRecorder.startRecording();

            if (operationGeneration !== transitionGeneration) {
              await stopAndCleanupSession(startedSession);
              return;
            }

            session = startedSession;
            emit({ status: 'recording' });
            maxDurationTimer = timer.setTimeout(() => {
              stopRecording('max_duration').catch((error: unknown) => {
                // Recorder state already shows the failure; nothing awaits this timer-driven stop.
                reportError(error, 'audioRecorder.maxDurationStop');
              });
            }, MAX_RECORDING_DURATION_MS);
          } catch (error) {
            reportError(error, 'audioRecorder.start');
            const primaryError = normalizeRecordingError(error);
            session = undefined;

            if (operationGeneration === transitionGeneration) {
              emit({ error: primaryError, status: 'failed' });
            }

            throw primaryError;
          }
        } finally {
          startPromise = undefined;
        }
      })();

      return startPromise;
    },
    stop: stopRecording,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function createExpoAudioRecorderAdapter({
  recorder,
  requestRecordingPermissionsAsync = requestExpoRecordingPermissionsAsync,
  setAudioModeAsync = setExpoAudioModeAsync,
}: ExpoAudioRecorderAdapterDependencies): AudioRecorderNativeAdapter {
  // Recording switches the shared audio session into a record-capable mode. Leaving it there
  // changes how later playback (such as Listen on the Translate tab) is routed, so every way out
  // of a recording puts the session back.
  async function restoreAudioMode() {
    try {
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
      });
    } catch (error) {
      reportError(error, 'audioRecorder.restoreAudioMode');
      // Restoring the session is best-effort and must not replace the recording outcome.
    }
  }

  return {
    async requestRecordingPermission() {
      const permission = await requestRecordingPermissionsAsync();
      return { granted: permission.granted };
    },
    async startRecording() {
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
      });

      try {
        await recorder.prepareToRecordAsync();
        recorder.record();
      } catch (error) {
        await restoreAudioMode();
        throw error;
      }

      return {
        async stop() {
          try {
            await recorder.stop();
          } finally {
            await restoreAudioMode();
          }

          const status = recorder.getStatus();

          return {
            durationMs: status.durationMillis,
            uri: recorder.uri ?? status.url,
          };
        },
        getTemporaryFileReference() {
          const status = recorder.getStatus();

          return {
            uri: recorder.uri ?? status.url,
          };
        },
      };
    },
  };
}

export function useExpoAudioRecordingController(): AudioRecordingController {
  const recorder = useAudioRecorder(SPEECH_RECORDING_OPTIONS);

  return useMemo(
    () =>
      createAudioRecordingController({
        nativeRecorder: createExpoAudioRecorderAdapter({ recorder }),
      }),
    [recorder],
  );
}
