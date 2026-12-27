import type { PendingRecordingFileSystem } from '../pendingRecordingStore';

export type InMemoryPendingRecordingFileSystem = PendingRecordingFileSystem & {
  /** Registers a recorded temp file so a move can find it. Unregistered moves fail. */
  readonly addRecordedFile: (uri: string, base64Audio: string) => void;
  /** Makes the next call (or the next `times` calls) of an operation throw. */
  readonly failNext: (
    operation: 'deleteAll' | 'moveAudioIntoPlace' | 'readAudioBase64' | 'readMetadata' | 'writeMetadata',
    error?: Error,
    times?: number,
  ) => void;
  readonly getRetainedAudio: () => string | null;
  readonly getRetainedMetadata: () => string | null;
  readonly hasRecordedFile: (uri: string) => boolean;
  readonly setRetained: (input: { readonly audio?: string | null; readonly metadata?: string | null }) => void;
};

/** Synthetic stand-in for the device cache directory. It never touches a real file. */
export function createInMemoryPendingRecordingFileSystem(): InMemoryPendingRecordingFileSystem {
  const recordedFiles = new Map<string, string>();
  const failures = new Map<string, { readonly error: Error; remaining: number }>();
  let retainedAudio: string | null = null;
  let retainedMetadata: string | null = null;

  function throwIfFailing(operation: string) {
    const failure = failures.get(operation);

    if (failure) {
      failure.remaining -= 1;
      if (failure.remaining <= 0) {
        failures.delete(operation);
      }

      throw failure.error;
    }
  }

  return {
    addRecordedFile(uri, base64Audio) {
      recordedFiles.set(uri, base64Audio);
    },
    audioExists: () => retainedAudio !== null,
    deleteAll() {
      throwIfFailing('deleteAll');
      retainedAudio = null;
      retainedMetadata = null;
    },
    failNext(operation, error = new Error(`synthetic ${operation} failure`), times = 1) {
      failures.set(operation, { error, remaining: times });
    },
    getAudioUri: () => 'file:///synthetic-cache/saycopy-pending-recording/recording.m4a',
    getRetainedAudio: () => retainedAudio,
    getRetainedMetadata: () => retainedMetadata,
    hasRecordedFile: (uri) => recordedFiles.has(uri),
    async moveAudioIntoPlace(sourceUri) {
      throwIfFailing('moveAudioIntoPlace');
      const recorded = recordedFiles.get(sourceUri);

      if (recorded === undefined) {
        throw new Error('synthetic source file is missing');
      }

      recordedFiles.delete(sourceUri);
      retainedMetadata = null;
      retainedAudio = recorded;
    },
    async readAudioBase64() {
      throwIfFailing('readAudioBase64');

      if (retainedAudio === null) {
        throw new Error('synthetic retained audio is missing');
      }

      return retainedAudio;
    },
    readMetadata() {
      throwIfFailing('readMetadata');

      return retainedMetadata;
    },
    setRetained(input) {
      if (input.audio !== undefined) {
        retainedAudio = input.audio;
      }

      if (input.metadata !== undefined) {
        retainedMetadata = input.metadata;
      }
    },
    writeMetadata(json) {
      throwIfFailing('writeMetadata');
      retainedMetadata = json;
    },
  };
}
