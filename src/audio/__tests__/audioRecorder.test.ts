import { renderHook } from '@testing-library/react-native';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
} from 'expo-audio';

import type { FlowAudioInput } from '../../flows/types';
import { configureErrorReporting } from '../../observability/errorReporting';
import {
  createAudioRecordingController,
  createExpoAudioRecorderAdapter,
  type AudioRecorderNativeAdapter,
  type AudioRecordingControllerTimer,
  type NativeAudioRecordingSession,
  SPEECH_RECORDING_OPTIONS,
  useExpoAudioRecordingController,
} from '../audioRecorder';

jest.mock('expo-audio', () => ({
  RecordingPresets: {
    HIGH_QUALITY: {
      extension: '.m4a',
      sampleRate: 44100,
    },
  },
  requestRecordingPermissionsAsync: jest.fn(),
  setAudioModeAsync: jest.fn(),
  useAudioRecorder: jest.fn(),
}));

const mockExpoRecorder = {
  getStatus: jest.fn(() => ({
    canRecord: false,
    durationMillis: 1000,
    isRecording: false,
    mediaServicesDidReset: false,
    url: 'file:///tmp/expo-recording.m4a',
  })),
  prepareToRecordAsync: jest.fn().mockResolvedValue(undefined),
  record: jest.fn(),
  stop: jest.fn().mockResolvedValue(undefined),
  uri: 'file:///tmp/expo-recording.m4a',
};
const mockRequestRecordingPermissionsAsync = jest.fn().mockResolvedValue({ granted: true });
const mockSetAudioModeAsync = jest.fn().mockResolvedValue(undefined);

function createDeferred<T>() {
  let reject!: (reason?: unknown) => void;
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return {
    promise,
    reject,
    resolve,
  };
}

function createManualTimer(): AudioRecordingControllerTimer & {
  readonly setTimeout: jest.Mock;
  readonly clearTimeout: jest.Mock;
  fireNext: () => Promise<void>;
} {
  const callbacks = new Map<number, () => void>();
  let nextId = 1;

  return {
    setTimeout: jest.fn((callback: () => void, _delayMs: number) => {
      const id = nextId;
      nextId += 1;
      callbacks.set(id, callback);
      return id;
    }),
    clearTimeout: jest.fn((id: number) => {
      callbacks.delete(id);
    }),
    async fireNext() {
      const [id, callback] = callbacks.entries().next().value ?? [];
      if (id === undefined || callback === undefined) {
        return;
      }

      callbacks.delete(id);
      callback();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

function createSession(input: {
  readonly uri?: string;
  readonly durationMs?: number;
  readonly stopError?: Error;
} = {}): NativeAudioRecordingSession {
  const uri = input.uri ?? 'file:///tmp/recording.m4a';
  const durationMs = input.durationMs ?? 1250;

  return {
    stop: jest.fn(async () => {
      if (input.stopError) {
        throw input.stopError;
      }

      return { durationMs, uri };
    }),
    getTemporaryFileReference: jest.fn(() => ({ uri })),
  };
}

function createNativeAdapter(session: NativeAudioRecordingSession): AudioRecorderNativeAdapter {
  return {
    requestRecordingPermission: jest.fn().mockResolvedValue({ granted: true }),
    startRecording: jest.fn().mockResolvedValue(session),
  };
}

describe('createAudioRecordingController', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('moves through permission, recording, stopping, stopped, and processing states', async () => {
    const session = createSession({ durationMs: 2345 });
    const nativeRecorder = createNativeAdapter(session);
    const timer = createManualTimer();
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('base64-audio') },
      nativeRecorder,
      temporaryAudio: cleanup,
      timer,
    });
    const states = [controller.getState().status];
    controller.subscribe((state) => states.push(state.status));

    await controller.start();
    const audio = await controller.stop();
    await controller.processStoppedAudio(async (stoppedAudio) => {
      expect(stoppedAudio).toEqual(audio);
    });

    expect(states).toEqual([
      'idle',
      'requesting_permission',
      'recording',
      'stopping',
      'stopped',
      'processing',
      'stopped',
    ]);
    expect(nativeRecorder.startRecording).toHaveBeenCalledWith();
    expect(audio).toEqual({
      uri: 'file:///tmp/recording.m4a',
      base64Audio: 'base64-audio',
      format: 'm4a',
      durationMs: 2345,
    });
  });

  it('enters failed state when microphone permission is denied', async () => {
    const nativeRecorder: AudioRecorderNativeAdapter = {
      requestRecordingPermission: jest.fn().mockResolvedValue({ granted: false }),
      startRecording: jest.fn(),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn() },
      nativeRecorder,
      temporaryAudio: { cleanup: jest.fn() },
    });
    const states = [controller.getState().status];
    controller.subscribe((state) => states.push(state.status));

    await expect(controller.start()).rejects.toMatchObject({
      code: 'permission_denied',
    });

    expect(states).toEqual(['idle', 'requesting_permission', 'failed']);
    expect(nativeRecorder.startRecording).not.toHaveBeenCalled();
  });

  it('serializes concurrent start calls into one native session and one timer', async () => {
    const session = createSession();
    const startDeferred = createDeferred<NativeAudioRecordingSession>();
    const nativeRecorder: AudioRecorderNativeAdapter = {
      requestRecordingPermission: jest.fn().mockResolvedValue({ granted: true }),
      startRecording: jest.fn().mockReturnValue(startDeferred.promise),
    };
    const timer = createManualTimer();
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('serialized-start-base64') },
      nativeRecorder,
      temporaryAudio: { cleanup: jest.fn() },
      timer,
    });

    const firstStart = controller.start();
    const secondStart = controller.start();
    startDeferred.resolve(session);
    await Promise.all([firstStart, secondStart]);

    expect(nativeRecorder.requestRecordingPermission).toHaveBeenCalledTimes(1);
    expect(nativeRecorder.startRecording).toHaveBeenCalledTimes(1);
    expect(timer.setTimeout).toHaveBeenCalledTimes(1);

    await controller.cancel();
  });

  it('auto-stops recording at the 3 minute cap', async () => {
    const session = createSession({ durationMs: 180000 });
    const nativeRecorder = createNativeAdapter(session);
    const timer = createManualTimer();
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('capped-base64') },
      nativeRecorder,
      temporaryAudio: { cleanup: jest.fn() },
      timer,
    });

    await controller.start();
    await timer.fireNext();

    expect(timer.setTimeout).toHaveBeenCalledWith(expect.any(Function), 180000);
    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      audio: {
        durationMs: 180000,
        uri: 'file:///tmp/recording.m4a',
      },
      stopReason: 'max_duration',
      status: 'stopped',
    });
  });

  it('cleans abandoned stopped audio before starting a new recording', async () => {
    const firstSession = createSession({ uri: 'file:///tmp/abandoned-recording.m4a' });
    const secondSession = createSession({ uri: 'file:///tmp/next-recording.m4a' });
    const nativeRecorder: AudioRecorderNativeAdapter = {
      requestRecordingPermission: jest.fn().mockResolvedValue({ granted: true }),
      startRecording: jest.fn().mockResolvedValueOnce(firstSession).mockResolvedValueOnce(secondSession),
    };
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const timer = createManualTimer();
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('abandoned-base64') },
      nativeRecorder,
      temporaryAudio: cleanup,
      timer,
    });

    await controller.start();
    await controller.stop();
    await controller.start();

    expect(cleanup.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/abandoned-recording.m4a',
    });
    expect(nativeRecorder.startRecording).toHaveBeenCalledTimes(2);
    expect(controller.getState()).toEqual({ status: 'recording' });

    await controller.cancel();
  });

  it('blocks a new start while stopped audio cancellation cleanup is pending', async () => {
    const cleanupDeferred = createDeferred<void>();
    const firstSession = createSession({ uri: 'file:///tmp/cancel-before-restart.m4a' });
    const secondSession = createSession({ uri: 'file:///tmp/restart-after-cancel.m4a' });
    const nativeRecorder: AudioRecorderNativeAdapter = {
      requestRecordingPermission: jest.fn().mockResolvedValue({ granted: true }),
      startRecording: jest.fn().mockResolvedValueOnce(firstSession).mockResolvedValueOnce(secondSession),
    };
    const cleanup = {
      cleanup: jest.fn().mockReturnValueOnce(cleanupDeferred.promise).mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('cancel-before-restart-base64') },
      nativeRecorder,
      temporaryAudio: cleanup,
    });

    await controller.start();
    await controller.stop();

    const cancelPromise = controller.cancel();
    expect(controller.getState()).toEqual({ status: 'stopping' });

    await controller.start();

    expect(nativeRecorder.startRecording).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ status: 'stopping' });

    cleanupDeferred.resolve();
    await cancelPromise;

    expect(cleanup.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/cancel-before-restart.m4a',
    });
    expect(controller.getState()).toEqual({ status: 'idle' });

    await controller.start();

    expect(nativeRecorder.startRecording).toHaveBeenCalledTimes(2);
    expect(controller.getState()).toEqual({ status: 'recording' });

    await controller.cancel();
  });

  it('does not open a native session when cancel interrupts restart cleanup', async () => {
    const cleanupBeforeRestart = createDeferred<void>();
    const firstSession = createSession({ uri: 'file:///tmp/restart-cancel-first.m4a' });
    const secondSession = createSession({ uri: 'file:///tmp/restart-cancel-second.m4a' });
    const nativeRecorder: AudioRecorderNativeAdapter = {
      requestRecordingPermission: jest.fn().mockResolvedValue({ granted: true }),
      startRecording: jest.fn().mockResolvedValueOnce(firstSession).mockResolvedValueOnce(secondSession),
    };
    const cleanup = {
      cleanup: jest.fn().mockReturnValueOnce(cleanupBeforeRestart.promise).mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('restart-cancel-base64') },
      nativeRecorder,
      temporaryAudio: cleanup,
    });

    await controller.start();
    await controller.stop();

    const restartPromise = controller.start();
    expect(cleanup.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/restart-cancel-first.m4a',
    });

    const cancelPromise = controller.cancel();
    expect(controller.getState()).toEqual({ status: 'stopping' });

    cleanupBeforeRestart.resolve();
    await Promise.all([restartPromise, cancelPromise]);

    expect(nativeRecorder.requestRecordingPermission).toHaveBeenCalledTimes(1);
    expect(nativeRecorder.startRecording).toHaveBeenCalledTimes(1);
    expect(secondSession.stop).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual({ status: 'idle' });
  });

  it('adapts an explicit public Expo recorder instance without the private AudioModule constructor', async () => {
    const adapter = createExpoAudioRecorderAdapter({
      recorder: mockExpoRecorder,
      requestRecordingPermissionsAsync: mockRequestRecordingPermissionsAsync,
      setAudioModeAsync: mockSetAudioModeAsync,
    });

    const permission = await adapter.requestRecordingPermission();
    const session = await adapter.startRecording();
    const stoppedRecording = await session.stop();

    expect(permission).toEqual({ granted: true });
    expect(mockSetAudioModeAsync).toHaveBeenCalledWith({
      allowsRecording: true,
      playsInSilentMode: true,
    });
    expect(mockExpoRecorder.prepareToRecordAsync).toHaveBeenCalledWith();
    expect(mockExpoRecorder.record).toHaveBeenCalledWith();
    expect(stoppedRecording).toEqual({
      durationMs: 1000,
      uri: 'file:///tmp/expo-recording.m4a',
    });
  });

  it('creates the default recording controller with speech-sized mono audio', () => {
    const mockedUseAudioRecorder = useAudioRecorder as jest.MockedFunction<
      typeof useAudioRecorder
    >;
    mockedUseAudioRecorder.mockReturnValue(mockExpoRecorder as never);

    const { result } = renderHook(() => useExpoAudioRecordingController());

    expect(mockedUseAudioRecorder).toHaveBeenCalledWith(SPEECH_RECORDING_OPTIONS);
    expect(SPEECH_RECORDING_OPTIONS).toEqual(
      expect.objectContaining({
        ...RecordingPresets.HIGH_QUALITY,
        bitRate: 32000,
        numberOfChannels: 1,
        sampleRate: 16000,
      }),
    );
    expect(requestRecordingPermissionsAsync).toBeDefined();
    expect(setAudioModeAsync).toBeDefined();
    expect(result.current?.getState()).toEqual({ status: 'idle' });
  });

  it('cleans temporary audio after successful result creation', async () => {
    const session = createSession();
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('success-base64') },
      nativeRecorder: createNativeAdapter(session),
      temporaryAudio: cleanup,
    });

    await controller.start();
    await controller.stop();
    await controller.processStoppedAudio(async () => undefined);

    expect(cleanup.cleanup).toHaveBeenCalledWith({ uri: 'file:///tmp/recording.m4a' });
  });

  it('cleans temporary audio when recording is canceled', async () => {
    const session = createSession();
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('unused-base64') },
      nativeRecorder: createNativeAdapter(session),
      temporaryAudio: cleanup,
    });

    await controller.start();
    await controller.cancel();

    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(cleanup.cleanup).toHaveBeenCalledWith({ uri: 'file:///tmp/recording.m4a' });
    expect(controller.getState()).toEqual({ status: 'idle' });
  });

  it('serializes repeated cancel calls while native stop is pending', async () => {
    const stopDeferred = createDeferred<{
      readonly durationMs: number;
      readonly uri: string;
    }>();
    const session: NativeAudioRecordingSession = {
      getTemporaryFileReference: jest.fn(() => ({ uri: 'file:///tmp/repeated-cancel.m4a' })),
      stop: jest.fn().mockReturnValue(stopDeferred.promise),
    };
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('unused-repeated-cancel') },
      nativeRecorder: createNativeAdapter(session),
      temporaryAudio: cleanup,
    });

    await controller.start();
    const firstCancel = controller.cancel();
    const secondCancel = controller.cancel();

    stopDeferred.resolve({
      durationMs: 1200,
      uri: 'file:///tmp/repeated-cancel.m4a',
    });

    await Promise.all([firstCancel, secondCancel]);

    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(cleanup.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/repeated-cancel.m4a',
    });
    expect(controller.getState()).toEqual({ status: 'idle' });
  });

  it('does not call native stop twice when stop is requested during cancel', async () => {
    const stopDeferred = createDeferred<{
      readonly durationMs: number;
      readonly uri: string;
    }>();
    const session: NativeAudioRecordingSession = {
      getTemporaryFileReference: jest.fn(() => ({ uri: 'file:///tmp/cancel-then-stop.m4a' })),
      stop: jest.fn().mockReturnValue(stopDeferred.promise),
    };
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('cancel-then-stop-base64') },
      nativeRecorder: createNativeAdapter(session),
      temporaryAudio: cleanup,
    });

    await controller.start();
    const cancelPromise = controller.cancel();
    const stopPromise = controller.stop().catch((error: unknown) => error);

    stopDeferred.resolve({
      durationMs: 1300,
      uri: 'file:///tmp/cancel-then-stop.m4a',
    });

    await Promise.all([cancelPromise, stopPromise]);

    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(cleanup.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/cancel-then-stop.m4a',
    });
    expect(controller.getState()).toEqual({ status: 'idle' });
  });

  it('cancels during an in-flight stop by cleaning the stopped audio and staying idle', async () => {
    const stopDeferred = createDeferred<{
      readonly durationMs: number;
      readonly uri: string;
    }>();
    const readDeferred = createDeferred<string>();
    const session: NativeAudioRecordingSession = {
      getTemporaryFileReference: jest.fn(() => ({ uri: 'file:///tmp/cancel-during-stop.m4a' })),
      stop: jest.fn().mockReturnValue(stopDeferred.promise),
    };
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockReturnValue(readDeferred.promise) },
      nativeRecorder: createNativeAdapter(session),
      temporaryAudio: cleanup,
    });

    await controller.start();
    const stopPromise = controller.stop();
    const cancelPromise = controller.cancel();

    stopDeferred.resolve({
      durationMs: 987,
      uri: 'file:///tmp/cancel-during-stop.m4a',
    });
    readDeferred.resolve('cancel-during-stop-base64');

    await Promise.all([stopPromise, cancelPromise]);

    expect(cleanup.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/cancel-during-stop.m4a',
    });
    expect(controller.getState()).toEqual({ status: 'idle' });
  });

  it('suppresses processing completion state after cancellation', async () => {
    const processorDeferred = createDeferred<void>();
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('processing-cancel-base64') },
      nativeRecorder: createNativeAdapter(
        createSession({ uri: 'file:///tmp/processing-cancel.m4a' }),
      ),
      temporaryAudio: cleanup,
    });

    await controller.start();
    await controller.stop();
    const processingPromise = controller.processStoppedAudio(async () => {
      await processorDeferred.promise;
    });
    const cancelPromise = controller.cancel();

    processorDeferred.resolve();
    await Promise.all([processingPromise, cancelPromise]);

    expect(cleanup.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/processing-cancel.m4a',
    });
    expect(controller.getState()).toEqual({ status: 'idle' });
  });

  it('runs one processor when a manual stop and the 3 minute timer collide', async () => {
    const timer = createManualTimer();
    const session = createSession({ uri: 'file:///tmp/collision.m4a' });
    const cleanup = { cleanup: jest.fn().mockResolvedValue(undefined) };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('collision-base64') },
      nativeRecorder: createNativeAdapter(session),
      temporaryAudio: cleanup,
      timer,
    });
    const processorDeferred = createDeferred<void>();
    const firstProcessor = jest.fn(() => processorDeferred.promise);
    const secondProcessor = jest.fn(async () => undefined);

    await controller.start();
    // The timer fires and, in the same tick, the user taps Stop.
    const timerStop = timer.fireNext();
    const manualStop = controller.stop();
    await Promise.all([timerStop, manualStop]);

    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ status: 'stopped', stopReason: 'max_duration' });

    const firstRun = controller.processStoppedAudio(firstProcessor);
    const secondRun = controller.processStoppedAudio(secondProcessor);
    processorDeferred.resolve();
    await Promise.all([firstRun, secondRun]);

    expect(firstProcessor).toHaveBeenCalledTimes(1);
    expect(secondProcessor).not.toHaveBeenCalled();
    expect(cleanup.cleanup).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ status: 'stopped' });
    await expect(controller.processStoppedAudio(secondProcessor)).rejects.toMatchObject({
      code: 'recording_not_started',
    });
    expect(secondProcessor).not.toHaveBeenCalled();
  });

  it('shares one failure with every caller that joined the same processing run', async () => {
    const primaryError = new Error('mock result creation failed');
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('joined-base64') },
      nativeRecorder: createNativeAdapter(createSession()),
      temporaryAudio: { cleanup: jest.fn().mockResolvedValue(undefined) },
    });
    const processor = jest.fn(async () => {
      throw primaryError;
    });

    await controller.start();
    await controller.stop();
    const results = await Promise.allSettled([
      controller.processStoppedAudio(processor),
      controller.processStoppedAudio(processor),
    ]);

    expect(processor).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { status: 'rejected', reason: primaryError },
      { status: 'rejected', reason: primaryError },
    ]);
  });

  it('leaves the file alone and returns to idle when the processor keeps the recording', async () => {
    const cleanup = { cleanup: jest.fn().mockResolvedValue(undefined) };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('kept-base64') },
      nativeRecorder: createNativeAdapter(createSession({ uri: 'file:///tmp/kept.m4a' })),
      temporaryAudio: cleanup,
    });

    await controller.start();
    await controller.stop();
    await controller.processStoppedAudio(async () => 'retained');

    expect(cleanup.cleanup).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual({ status: 'idle' });
  });

  it('processes the next recording after a cancelled run, never reusing the cancelled one', async () => {
    const cancelledDeferred = createDeferred<void>();
    const startRecording = jest
      .fn()
      .mockResolvedValueOnce(createSession({ uri: 'file:///tmp/first.m4a' }))
      .mockResolvedValueOnce(createSession({ uri: 'file:///tmp/second.m4a' }));
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue('next-base64') },
      nativeRecorder: {
        requestRecordingPermission: jest.fn().mockResolvedValue({ granted: true }),
        startRecording,
      },
      temporaryAudio: { cleanup: jest.fn().mockResolvedValue(undefined) },
    });

    await controller.start();
    await controller.stop();
    const cancelledRun = controller.processStoppedAudio(() => cancelledDeferred.promise);
    await controller.cancel();

    await controller.start();
    await controller.stop();
    const nextProcessor = jest.fn(async () => undefined);
    await controller.processStoppedAudio(nextProcessor);

    expect(nextProcessor).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'file:///tmp/second.m4a' }),
    );
    cancelledDeferred.resolve();
    await cancelledRun;
    expect(controller.getState()).toEqual({ status: 'stopped' });
  });

  it('surfaces a failed 3 minute auto-stop through state instead of an unhandled rejection', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);

    try {
      const timer = createManualTimer();
      const stopError = new Error('native stop failed for file:///private/recording.m4a');
      const controller = createAudioRecordingController({
        audioFileReader: { readBase64: jest.fn().mockResolvedValue('unused') },
        nativeRecorder: createNativeAdapter(createSession({ stopError })),
        temporaryAudio: { cleanup: jest.fn().mockResolvedValue(undefined) },
        timer,
      });

      await controller.start();
      await timer.fireNext();
      await new Promise<void>((resolve) => setImmediate(() => resolve()));

      expect(controller.getState()).toMatchObject({ error: stopError, status: 'failed' });
      expect(unhandled).not.toHaveBeenCalled();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0][1]).toEqual({
        operation: 'audioRecorder.stopRecording',
        category: 'unknown',
      });
      expect(JSON.stringify(capture.mock.calls)).not.toContain('private');
    } finally {
      process.off('unhandledRejection', unhandled);
      configureErrorReporting(undefined);
    }
  });

  describe('interrupting a recording that cannot continue', () => {
    function createInterruptHarness(input: Parameters<typeof createSession>[0] = {}) {
      const timer = createManualTimer();
      const session = createSession({ uri: 'file:///tmp/interrupted.m4a', ...input });
      const cleanup = { cleanup: jest.fn().mockResolvedValue(undefined) };
      const readBase64 = jest.fn().mockResolvedValue('interrupted-base64');
      const controller = createAudioRecordingController({
        audioFileReader: { readBase64 },
        nativeRecorder: createNativeAdapter(session),
        temporaryAudio: cleanup,
        timer,
      });

      return { cleanup, controller, readBase64, session, timer };
    }

    it('hands the file over without reading it into memory', async () => {
      const { cleanup, controller, readBase64, session, timer } = createInterruptHarness();
      const keep = jest.fn(async () => 'retained' as const);
      const states: string[] = [];
      controller.subscribe((state) => states.push(state.status));

      await controller.start();
      states.length = 0;
      await controller.interrupt(keep);

      expect(session.stop).toHaveBeenCalledTimes(1);
      expect(keep).toHaveBeenCalledWith({ uri: 'file:///tmp/interrupted.m4a', durationMs: 1250 });
      expect(readBase64).not.toHaveBeenCalled();
      expect(cleanup.cleanup).not.toHaveBeenCalled();
      expect(states).toEqual(['stopping', 'idle']);
      // The 3 minute cap belongs to the recording that just ended.
      expect(timer.clearTimeout).toHaveBeenCalledTimes(1);
    });

    it('keeps the recording even when reading it would have failed', async () => {
      const { cleanup, controller, readBase64 } = createInterruptHarness();
      readBase64.mockRejectedValue(new Error('not enough memory to read the file'));
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      await controller.interrupt(keep);

      expect(keep).toHaveBeenCalledTimes(1);
      expect(cleanup.cleanup).not.toHaveBeenCalled();
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('deletes the file when nobody keeps it', async () => {
      const { cleanup, controller } = createInterruptHarness();

      await controller.start();
      await controller.interrupt(async () => undefined);

      expect(cleanup.cleanup).toHaveBeenCalledWith({ uri: 'file:///tmp/interrupted.m4a' });
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('deletes the file and reports once when keeping it throws', async () => {
      const capture = jest.fn();
      configureErrorReporting(capture);

      try {
        const { cleanup, controller } = createInterruptHarness();

        await controller.start();
        await controller.interrupt(async () => {
          throw new Error('disk full at file:///private/recording.m4a');
        });

        expect(cleanup.cleanup).toHaveBeenCalledTimes(1);
        expect(controller.getState()).toEqual({ status: 'idle' });
        expect(capture).toHaveBeenCalledTimes(1);
        expect(capture.mock.calls[0][1]).toEqual({
          operation: 'audioRecorder.interrupt',
          category: 'unknown',
        });
        expect(JSON.stringify(capture.mock.calls)).not.toContain('private');
      } finally {
        configureErrorReporting(undefined);
      }
    });

    it('shows the failure and keeps nothing when the native stop fails', async () => {
      const stopError = new Error('native stop failed');
      const { cleanup, controller } = createInterruptHarness({ stopError });
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      await controller.interrupt(keep);

      expect(keep).not.toHaveBeenCalled();
      expect(cleanup.cleanup).toHaveBeenCalledWith({ uri: 'file:///tmp/interrupted.m4a' });
      expect(controller.getState()).toMatchObject({ error: stopError, status: 'failed' });
    });

    it('stops the native recorder once when interrupted twice', async () => {
      const { controller, session } = createInterruptHarness();
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      await Promise.all([controller.interrupt(keep), controller.interrupt(keep)]);

      expect(session.stop).toHaveBeenCalledTimes(1);
      expect(keep).toHaveBeenCalledTimes(1);
    });

    it('keeps a recording that had already stopped', async () => {
      const { cleanup, controller } = createInterruptHarness();
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      await controller.stop();
      await controller.interrupt(keep);

      expect(keep).toHaveBeenCalledWith({ uri: 'file:///tmp/interrupted.m4a', durationMs: 1250 });
      expect(cleanup.cleanup).not.toHaveBeenCalled();
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('waits for a stop that is already running instead of stopping twice', async () => {
      const { controller, session } = createInterruptHarness();
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      const stopping = controller.stop();
      const interrupting = controller.interrupt(keep);
      await Promise.all([stopping, interrupting]);

      expect(session.stop).toHaveBeenCalledTimes(1);
      expect(keep).toHaveBeenCalledTimes(1);
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('leaves a recording that is being processed alone', async () => {
      const { cleanup, controller } = createInterruptHarness();
      const processorDeferred = createDeferred<void>();
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      await controller.stop();
      const processing = controller.processStoppedAudio(() => processorDeferred.promise);
      await controller.interrupt(keep);

      expect(keep).not.toHaveBeenCalled();
      expect(controller.getState()).toMatchObject({ status: 'processing' });

      processorDeferred.resolve();
      await processing;
      expect(cleanup.cleanup).toHaveBeenCalledTimes(1);
    });

    it('does nothing when there is no recording', async () => {
      const { controller, session } = createInterruptHarness();
      const keep = jest.fn(async () => 'retained' as const);

      await controller.interrupt(keep);

      expect(keep).not.toHaveBeenCalled();
      expect(session.stop).not.toHaveBeenCalled();
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('deletes the recording when it is cancelled while being interrupted', async () => {
      const stopDeferred = createDeferred<{ durationMs: number; uri: string }>();
      const timer = createManualTimer();
      const session: NativeAudioRecordingSession = {
        getTemporaryFileReference: jest.fn(() => ({ uri: 'file:///tmp/interrupted.m4a' })),
        stop: jest.fn(() => stopDeferred.promise),
      };
      const cleanup = { cleanup: jest.fn().mockResolvedValue(undefined) };
      const controller = createAudioRecordingController({
        audioFileReader: { readBase64: jest.fn() },
        nativeRecorder: createNativeAdapter(session),
        temporaryAudio: cleanup,
        timer,
      });
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      const interrupting = controller.interrupt(keep);
      await controller.cancel();
      stopDeferred.resolve({ durationMs: 900, uri: 'file:///tmp/interrupted.m4a' });
      await interrupting;

      // Cancel means delete; the interruption must not quietly keep the file after all.
      expect(keep).not.toHaveBeenCalled();
      expect(cleanup.cleanup).toHaveBeenCalledWith({ uri: 'file:///tmp/interrupted.m4a' });
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('refuses a Stop and a new recording while the interruption is still finishing', async () => {
      const stopDeferred = createDeferred<{ durationMs: number; uri: string }>();
      const session: NativeAudioRecordingSession = {
        getTemporaryFileReference: jest.fn(() => ({ uri: 'file:///tmp/interrupted.m4a' })),
        stop: jest.fn(() => stopDeferred.promise),
      };
      const readBase64 = jest.fn().mockResolvedValue('interrupted-base64');
      const nativeRecorder = createNativeAdapter(session);
      const controller = createAudioRecordingController({
        audioFileReader: { readBase64 },
        nativeRecorder,
        temporaryAudio: { cleanup: jest.fn().mockResolvedValue(undefined) },
        timer: createManualTimer(),
      });
      const keep = jest.fn(async () => 'retained' as const);

      await controller.start();
      const interrupting = controller.interrupt(keep);

      // The file belongs to the interruption now: it is neither read nor recorded over.
      await expect(controller.stop()).rejects.toMatchObject({
        code: 'recording_not_started',
        message: 'Recording was interrupted.',
      });
      await controller.start();
      expect(nativeRecorder.startRecording).toHaveBeenCalledTimes(1);

      stopDeferred.resolve({ durationMs: 900, uri: 'file:///tmp/interrupted.m4a' });
      await interrupting;

      expect(session.stop).toHaveBeenCalledTimes(1);
      expect(readBase64).not.toHaveBeenCalled();
      expect(keep).toHaveBeenCalledWith({ uri: 'file:///tmp/interrupted.m4a', durationMs: 900 });
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('lets the next recording start after an interruption', async () => {
      const { controller, session } = createInterruptHarness();

      await controller.start();
      await controller.interrupt(async () => 'retained');
      await controller.start();

      expect(controller.getState()).toEqual({ status: 'recording' });
      await expect(controller.stop()).resolves.toMatchObject({ base64Audio: 'interrupted-base64' });
      expect(session.stop).toHaveBeenCalledTimes(2);
    });
  });

  describe('audio session restoration', () => {
    const recordingMode = { allowsRecording: true, playsInSilentMode: true };
    const restoredMode = { allowsRecording: false, playsInSilentMode: true };

    function createRecorder(overrides: Partial<typeof mockExpoRecorder> = {}) {
      return { ...mockExpoRecorder, ...overrides };
    }

    it('puts the audio session back after a recording stops', async () => {
      const setAudioModeAsync = jest.fn().mockResolvedValue(undefined);
      const adapter = createExpoAudioRecorderAdapter({
        recorder: createRecorder(),
        requestRecordingPermissionsAsync: mockRequestRecordingPermissionsAsync,
        setAudioModeAsync,
      });

      const session = await adapter.startRecording();
      expect(setAudioModeAsync.mock.calls).toEqual([[recordingMode]]);

      await session.stop();
      expect(setAudioModeAsync.mock.calls).toEqual([[recordingMode], [restoredMode]]);
    });

    it('puts the audio session back when the recording is cancelled', async () => {
      const setAudioModeAsync = jest.fn().mockResolvedValue(undefined);
      const controller = createAudioRecordingController({
        audioFileReader: { readBase64: jest.fn().mockResolvedValue('unused') },
        nativeRecorder: createExpoAudioRecorderAdapter({
          recorder: createRecorder(),
          requestRecordingPermissionsAsync: mockRequestRecordingPermissionsAsync,
          setAudioModeAsync,
        }),
        temporaryAudio: { cleanup: jest.fn().mockResolvedValue(undefined) },
      });

      await controller.start();
      await controller.cancel();

      expect(setAudioModeAsync.mock.calls).toEqual([[recordingMode], [restoredMode]]);
      expect(controller.getState()).toEqual({ status: 'idle' });
    });

    it('puts the audio session back when the native stop fails', async () => {
      const setAudioModeAsync = jest.fn().mockResolvedValue(undefined);
      const stopError = new Error('native stop failed');
      const adapter = createExpoAudioRecorderAdapter({
        recorder: createRecorder({ stop: jest.fn().mockRejectedValue(stopError) }),
        requestRecordingPermissionsAsync: mockRequestRecordingPermissionsAsync,
        setAudioModeAsync,
      });

      const session = await adapter.startRecording();
      await expect(session.stop()).rejects.toBe(stopError);

      expect(setAudioModeAsync.mock.calls).toEqual([[recordingMode], [restoredMode]]);
    });

    it('puts the audio session back when recording cannot start', async () => {
      const setAudioModeAsync = jest.fn().mockResolvedValue(undefined);
      const prepareError = new Error('recorder unavailable');
      const adapter = createExpoAudioRecorderAdapter({
        recorder: createRecorder({
          prepareToRecordAsync: jest.fn().mockRejectedValue(prepareError),
        }),
        requestRecordingPermissionsAsync: mockRequestRecordingPermissionsAsync,
        setAudioModeAsync,
      });

      await expect(adapter.startRecording()).rejects.toBe(prepareError);

      expect(setAudioModeAsync.mock.calls).toEqual([[recordingMode], [restoredMode]]);
    });

    it('reports a failed restoration without changing the recording outcome', async () => {
      const capture = jest.fn();
      configureErrorReporting(capture);

      try {
        const setAudioModeAsync = jest
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('audio session busy'));
        const adapter = createExpoAudioRecorderAdapter({
          recorder: createRecorder(),
          requestRecordingPermissionsAsync: mockRequestRecordingPermissionsAsync,
          setAudioModeAsync,
        });

        const session = await adapter.startRecording();
        await expect(session.stop()).resolves.toEqual({
          durationMs: 1000,
          uri: 'file:///tmp/expo-recording.m4a',
        });

        expect(capture).toHaveBeenCalledTimes(1);
        expect(capture.mock.calls[0][1]).toEqual({
          operation: 'audioRecorder.restoreAudioMode',
          category: 'unknown',
        });
      } finally {
        configureErrorReporting(undefined);
      }
    });
  });

  it('cleans temporary audio and preserves the primary error for unrecoverable failures', async () => {
    const primaryError = new Error('mock result creation failed');
    const audio: FlowAudioInput = {
      uri: 'file:///tmp/unrecoverable.m4a',
      base64Audio: 'unrecoverable-base64',
      format: 'm4a',
    };
    const cleanup = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const controller = createAudioRecordingController({
      audioFileReader: { readBase64: jest.fn().mockResolvedValue(audio.base64Audio) },
      nativeRecorder: createNativeAdapter(createSession({ uri: audio.uri })),
      temporaryAudio: cleanup,
    });

    await controller.start();
    await controller.stop();

    await expect(
      controller.processStoppedAudio(async () => {
        throw primaryError;
      }),
    ).rejects.toBe(primaryError);

    expect(cleanup.cleanup).toHaveBeenCalledWith({ uri: 'file:///tmp/unrecoverable.m4a' });
    expect(controller.getState()).toMatchObject({
      error: primaryError,
      status: 'failed',
    });
  });
});
