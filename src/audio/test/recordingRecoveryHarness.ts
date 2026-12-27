import {
  createAudioRecordingController,
  type AudioRecordingControllerTimer,
  type NativeAudioRecordingSession,
} from '../audioRecorder';
import { createPendingRecordingStore } from '../pendingRecordingStore';
import { createInMemoryPendingRecordingFileSystem } from './inMemoryPendingRecordingFileSystem';

export const SYNTHETIC_RECORDED_URI = 'file:///synthetic-cache/Audio/screen-recording.m4a';
export const SYNTHETIC_AUDIO = 'SYNTHETIC_SCREEN_AUDIO';
export const SYNTHETIC_START_TIME = 1_800_000_000_000;

type ManualTimer = AudioRecordingControllerTimer & {
  /** Fires the oldest scheduled callback, which is the recorder's 3 minute cap. */
  readonly fire: () => void;
};

function createManualTimer(): ManualTimer {
  const callbacks = new Map<number, () => void>();
  let nextId = 1;

  return {
    clearTimeout: (id) => {
      callbacks.delete(id as unknown as number);
    },
    setTimeout: (callback) => {
      const id = nextId;
      nextId += 1;
      callbacks.set(id, callback);

      return id as unknown as ReturnType<typeof setTimeout>;
    },
    fire() {
      const next = callbacks.entries().next();
      if (next.done) {
        throw new Error('No recorder timer is scheduled.');
      }

      const [id, callback] = next.value;
      callbacks.delete(id);
      callback();
    },
  };
}

/**
 * The real recorder controller and kept-recording store over synthetic audio, files, and clock.
 * Nothing here touches a microphone, the device file system, or the network.
 */
export function createRecordingRecoveryHarness() {
  const fileSystem = createInMemoryPendingRecordingFileSystem();
  let currentTime = SYNTHETIC_START_TIME;
  const pendingRecordingStore = createPendingRecordingStore({
    fileSystem,
    now: () => currentTime,
  });
  const timer = createManualTimer();
  const session: NativeAudioRecordingSession & { readonly stop: jest.Mock } = {
    getTemporaryFileReference: jest.fn(() => ({ uri: SYNTHETIC_RECORDED_URI })),
    stop: jest.fn(async () => ({ durationMs: 2400, uri: SYNTHETIC_RECORDED_URI })),
  };
  const startRecording = jest.fn(async () => {
    fileSystem.addRecordedFile(SYNTHETIC_RECORDED_URI, SYNTHETIC_AUDIO);

    return session;
  });
  const deleteTemporaryAudio = jest.fn(async () => undefined);
  const readRecordedAudio = jest.fn(async () => SYNTHETIC_AUDIO);
  const recordingController = createAudioRecordingController({
    audioFileReader: { readBase64: readRecordedAudio },
    nativeRecorder: {
      requestRecordingPermission: jest.fn(async () => ({ granted: true })),
      startRecording,
    },
    temporaryAudio: { cleanup: deleteTemporaryAudio },
    timer,
  });

  return {
    advanceTime(ms: number) {
      currentTime += ms;
    },
    deleteTemporaryAudio,
    fileSystem,
    /** Puts a recording in the kept slot as if an earlier attempt had left it there. */
    async keepRecording(
      details: Parameters<typeof pendingRecordingStore.retain>[1],
    ): Promise<void> {
      fileSystem.addRecordedFile(SYNTHETIC_RECORDED_URI, SYNTHETIC_AUDIO);
      await pendingRecordingStore.retain({ uri: SYNTHETIC_RECORDED_URI }, details);
    },
    pendingRecordingStore,
    /** Reads a recorded file into memory. Interruptions must not need it. */
    readRecordedAudio,
    recordingController,
    session,
    startRecording,
    timer,
  };
}

export type RecordingRecoveryHarness = ReturnType<typeof createRecordingRecoveryHarness>;
