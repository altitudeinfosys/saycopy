import { createAppError } from '../../domain/errors';
import type { FlowAudioInput } from '../../flows/types';
import { configureErrorReporting } from '../../observability/errorReporting';
import {
  classifySendFailure,
  createPendingRecordingStore,
  PENDING_RECORDING_MAX_AGE_MS,
} from '../pendingRecordingStore';
import { createInMemoryPendingRecordingFileSystem } from '../test/inMemoryPendingRecordingFileSystem';

const RECORDED_URI = 'file:///synthetic-cache/Audio/recording-1.m4a';
const SYNTHETIC_AUDIO = 'SYNTHETIC_BASE64_AUDIO';
const START_TIME = 1_800_000_000_000;

function createDeferred<T>() {
  let reject!: (reason?: unknown) => void;
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return { promise, reject, resolve };
}

function createRecordedAudio(uri = RECORDED_URI): FlowAudioInput {
  return { uri, base64Audio: SYNTHETIC_AUDIO, format: 'm4a', durationMs: 4200 };
}

function createHarness() {
  const fileSystem = createInMemoryPendingRecordingFileSystem();
  let currentTime = START_TIME;
  const store = createPendingRecordingStore({ fileSystem, now: () => currentTime });

  fileSystem.addRecordedFile(RECORDED_URI, SYNTHETIC_AUDIO);

  return {
    advanceTime(ms: number) {
      currentTime += ms;
    },
    fileSystem,
    store,
  };
}

const networkError = createAppError('network_unavailable', 'Network connection to OpenRouter failed.', {
  provider: 'openrouter',
  retryable: true,
  delivery: 'uncertain',
});
const missingTokenError = createAppError('missing_token', 'OpenRouter API token is required.', {
  provider: 'openrouter',
  retryable: false,
  delivery: 'not_sent',
});

afterEach(() => {
  configureErrorReporting(undefined);
});

describe('pending recording store', () => {
  describe('failure classification', () => {
    it('keeps the delivery outcome reported by the provider layer', () => {
      expect(classifySendFailure(missingTokenError)).toBe('not_sent');
      expect(
        classifySendFailure(
          createAppError('auth_error', 'OpenRouter authentication failed.', { delivery: 'rejected' }),
        ),
      ).toBe('rejected');
      expect(classifySendFailure(networkError)).toBe('uncertain');
    });

    it('treats every unclassified failure as a possibly completed request', () => {
      expect(classifySendFailure(new Error('history write failed'))).toBe('uncertain');
      expect(classifySendFailure(createAppError('unknown', 'no delivery recorded'))).toBe('uncertain');
      expect(classifySendFailure({ category: 'unknown', message: 'x', delivery: 'bogus' })).toBe(
        'uncertain',
      );
      expect(classifySendFailure(undefined)).toBe('uncertain');
    });
  });

  describe('retention', () => {
    it('moves a failed recording into the private slot with content-free metadata', async () => {
      const { fileSystem, store } = createHarness();

      await expect(
        store.retain(createRecordedAudio(), {
          origin: 'transcribe',
          reason: 'uncertain',
          message: 'Network connection to OpenRouter failed.',
        }),
      ).resolves.toBe(true);

      expect(fileSystem.hasRecordedFile(RECORDED_URI)).toBe(false);
      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
      expect(store.getState()).toEqual({
        pending: {
          origin: 'transcribe',
          reason: 'uncertain',
          durationMs: 4200,
          retainedAt: START_TIME,
          expiresAt: START_TIME + PENDING_RECORDING_MAX_AGE_MS,
          message: 'Network connection to OpenRouter failed.',
        },
        sendingOrigin: null,
      });
      // Only fixed enums and numbers reach the disk: no message, path, audio, or transcript.
      expect(JSON.parse(fileSystem.getRetainedMetadata() ?? '')).toEqual({
        version: 1,
        origin: 'transcribe',
        reason: 'uncertain',
        retainedAt: START_TIME,
        durationMs: 4200,
      });
    });

    it('holds exactly one recording and never replaces it silently', async () => {
      const { fileSystem, store } = createHarness();
      const secondUri = 'file:///synthetic-cache/Audio/recording-2.m4a';
      fileSystem.addRecordedFile(secondUri, 'SECOND_SYNTHETIC_AUDIO');

      await store.retain(createRecordedAudio(), { origin: 'transcribe', reason: 'not_sent' });
      await expect(
        store.retain(createRecordedAudio(secondUri), { origin: 'translate', reason: 'not_sent' }),
      ).resolves.toBe(false);

      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
      expect(fileSystem.hasRecordedFile(secondUri)).toBe(true);
      expect(store.getState().pending?.origin).toBe('transcribe');
    });

    it('refuses a second retain that races the first one', async () => {
      const { fileSystem, store } = createHarness();
      const secondUri = 'file:///synthetic-cache/Audio/recording-2.m4a';
      fileSystem.addRecordedFile(secondUri, 'SECOND_SYNTHETIC_AUDIO');

      const results = await Promise.all([
        store.retain(createRecordedAudio(), { origin: 'transcribe', reason: 'not_sent' }),
        store.retain(createRecordedAudio(secondUri), { origin: 'translate', reason: 'not_sent' }),
      ]);

      expect(results).toEqual([true, false]);
      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    });

    it('reports a failed move, leaves nothing behind, and tells the caller it was not kept', async () => {
      const capture = jest.fn();
      configureErrorReporting(capture);
      const { fileSystem, store } = createHarness();
      fileSystem.failNext(
        'moveAudioIntoPlace',
        new Error(`cannot move ${RECORDED_URI} containing ${SYNTHETIC_AUDIO}`),
      );

      await expect(
        store.retain(createRecordedAudio(), { origin: 'transcribe', reason: 'not_sent' }),
      ).resolves.toBe(false);

      expect(store.getState().pending).toBeNull();
      expect(fileSystem.getRetainedAudio()).toBeNull();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0][1]).toEqual({
        operation: 'pendingRecordingStore.retain',
        category: 'unknown',
      });
      expect(JSON.stringify(capture.mock.calls)).not.toMatch(/SYNTHETIC|file:|recording-1/);
    });

    it('does not keep a recording that has no file on disk', async () => {
      const { store } = createHarness();

      await expect(
        store.retain(
          { base64Audio: SYNTHETIC_AUDIO, format: 'm4a' },
          { origin: 'transcribe', reason: 'not_sent' },
        ),
      ).resolves.toBe(false);
      expect(store.getState().pending).toBeNull();
    });

    it('deletes the recording once it is older than the retention limit', async () => {
      const { advanceTime, fileSystem, store } = createHarness();
      await store.retain(createRecordedAudio(), { origin: 'transcribe', reason: 'not_sent' });

      advanceTime(PENDING_RECORDING_MAX_AGE_MS - 1);
      store.enforceRetention();
      expect(store.getState().pending).not.toBeNull();

      advanceTime(1);
      store.enforceRetention();
      expect(store.getState().pending).toBeNull();
      expect(fileSystem.getRetainedAudio()).toBeNull();
      expect(fileSystem.getRetainedMetadata()).toBeNull();
    });
  });

  describe('launch sweep', () => {
    function createStoredMetadata(overrides: Record<string, unknown> = {}) {
      return JSON.stringify({
        version: 1,
        origin: 'transcribe',
        reason: 'uncertain',
        retainedAt: START_TIME - 60_000,
        durationMs: 4200,
        ...overrides,
      });
    }

    it('restores one valid recording without its session-only message', () => {
      const { fileSystem, store } = createHarness();
      fileSystem.setRetained({ audio: SYNTHETIC_AUDIO, metadata: createStoredMetadata() });

      store.restore();

      expect(store.getState().pending).toEqual({
        origin: 'transcribe',
        reason: 'uncertain',
        durationMs: 4200,
        retainedAt: START_TIME - 60_000,
        expiresAt: START_TIME - 60_000 + PENDING_RECORDING_MAX_AGE_MS,
      });
      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    });

    it.each([
      ['expired', createStoredMetadata({ retainedAt: START_TIME - PENDING_RECORDING_MAX_AGE_MS })],
      ['dated in the future', createStoredMetadata({ retainedAt: START_TIME + 60 * 60 * 1000 })],
      ['of an unknown version', createStoredMetadata({ version: 2 })],
      ['from an unknown tab', createStoredMetadata({ origin: 'history' })],
      ['with an unknown reason', createStoredMetadata({ reason: 'whatever' })],
      ['with a non-numeric timestamp', createStoredMetadata({ retainedAt: 'yesterday' })],
      ['with an invalid duration', createStoredMetadata({ durationMs: -5 })],
      ['unparseable', '{not json'],
      ['not an object', '"text"'],
      ['missing', null],
    ])('deletes a leftover recording whose metadata is %s', (_label, metadata) => {
      const { fileSystem, store } = createHarness();
      fileSystem.setRetained({ audio: SYNTHETIC_AUDIO, metadata });

      store.restore();

      expect(store.getState().pending).toBeNull();
      expect(fileSystem.getRetainedAudio()).toBeNull();
      expect(fileSystem.getRetainedMetadata()).toBeNull();
    });

    it('reports corrupt metadata by label only, never its content', () => {
      const capture = jest.fn();
      configureErrorReporting(capture);
      const { fileSystem, store } = createHarness();
      fileSystem.setRetained({ audio: SYNTHETIC_AUDIO, metadata: '{PRIVATE_NOTE not json' });

      store.restore();

      expect(fileSystem.getRetainedAudio()).toBeNull();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0][1]).toEqual({
        operation: 'pendingRecordingStore.parseMetadata',
        category: 'unknown',
      });
      expect(JSON.stringify(capture.mock.calls)).not.toMatch(/PRIVATE|SYNTHETIC|not json/);
    });

    it('deletes metadata that has no audio and reports an unreadable slot', () => {
      const capture = jest.fn();
      configureErrorReporting(capture);
      const orphan = createHarness();
      orphan.fileSystem.setRetained({ audio: null, metadata: createStoredMetadata() });
      orphan.store.restore();
      expect(orphan.store.getState().pending).toBeNull();
      expect(orphan.fileSystem.getRetainedMetadata()).toBeNull();

      const unreadable = createHarness();
      unreadable.fileSystem.setRetained({ audio: SYNTHETIC_AUDIO, metadata: createStoredMetadata() });
      unreadable.fileSystem.failNext('readMetadata');
      unreadable.store.restore();
      expect(unreadable.store.getState().pending).toBeNull();
      expect(unreadable.fileSystem.getRetainedAudio()).toBeNull();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0][1]).toEqual({
        operation: 'pendingRecordingStore.restore',
        category: 'unknown',
      });
    });

    it('never overwrites a recording kept earlier in the same session', async () => {
      const { fileSystem, store } = createHarness();
      await store.retain(createRecordedAudio(), { origin: 'translate', reason: 'interrupted' });

      store.restore();

      expect(store.getState().pending?.origin).toBe('translate');
      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    });
  });

  describe('first send of a recorded clip', () => {
    it('reports a successful send without keeping anything', async () => {
      const { fileSystem, store } = createHarness();
      const send = jest.fn(async () => undefined);
      const states: (string | null)[] = [];
      store.subscribe(() => states.push(store.getState().sendingOrigin));

      await expect(
        store.sendRecorded(createRecordedAudio(), { origin: 'transcribe', send }),
      ).resolves.toEqual({ status: 'sent' });

      expect(send).toHaveBeenCalledTimes(1);
      expect(states).toEqual(['transcribe', null]);
      expect(store.getState().pending).toBeNull();
      // The recorder still owns and deletes the temp file after a success.
      expect(fileSystem.hasRecordedFile(RECORDED_URI)).toBe(true);
      expect(fileSystem.getRetainedAudio()).toBeNull();
    });

    it.each([
      ['before the request', missingTokenError, 'not_sent'],
      ['with an unknown outcome', networkError, 'uncertain'],
    ] as const)('keeps a clip that failed %s', async (_label, error, reason) => {
      const { fileSystem, store } = createHarness();

      await expect(
        store.sendRecorded(createRecordedAudio(), {
          origin: 'transcribe',
          send: async () => {
            throw error;
          },
        }),
      ).resolves.toEqual({ status: 'retained', error });

      expect(store.getState()).toMatchObject({
        pending: { origin: 'transcribe', reason, message: error.message },
        sendingOrigin: null,
      });
      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    });

    it('never shows or stores the text of an unclassified exception', async () => {
      const { fileSystem, store } = createHarness();

      await store.sendRecorded(createRecordedAudio(), {
        origin: 'transcribe',
        send: async () => {
          throw new Error('PRIVATE TRANSCRIPT inside an exception message');
        },
      });

      expect(store.getState().pending).toMatchObject({ reason: 'uncertain' });
      expect(store.getState().pending?.message).toBeUndefined();
      expect(fileSystem.getRetainedMetadata()).not.toContain('PRIVATE');
    });

    it('leaves deletion to the recorder when the caller declines to keep the clip', async () => {
      const { fileSystem, store } = createHarness();

      await expect(
        store.sendRecorded(createRecordedAudio(), {
          origin: 'translate',
          send: async () => {
            throw networkError;
          },
          shouldRetain: () => false,
        }),
      ).resolves.toEqual({ status: 'failed', error: networkError });

      expect(store.getState().pending).toBeNull();
      expect(fileSystem.hasRecordedFile(RECORDED_URI)).toBe(true);
    });

    it('falls back to a plain failure when the clip cannot be kept', async () => {
      const { fileSystem, store } = createHarness();
      fileSystem.failNext('moveAudioIntoPlace');

      await expect(
        store.sendRecorded(createRecordedAudio(), {
          origin: 'transcribe',
          send: async () => {
            throw networkError;
          },
        }),
      ).resolves.toEqual({ status: 'failed', error: networkError });
      expect(store.getState()).toEqual({ pending: null, sendingOrigin: null });
    });
  });

  describe('sending the kept recording', () => {
    async function createHarnessWithPending() {
      const harness = createHarness();
      await harness.store.retain(createRecordedAudio(), {
        origin: 'transcribe',
        reason: 'not_sent',
        message: 'OpenRouter API token is required.',
      });

      return harness;
    }

    it('sends the kept audio once and deletes it after success', async () => {
      const { fileSystem, store } = await createHarnessWithPending();
      const send = jest.fn(async (_audio: FlowAudioInput) => undefined);

      await expect(store.sendPending(send)).resolves.toEqual({ status: 'sent' });

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toEqual({
        uri: fileSystem.getAudioUri(),
        base64Audio: SYNTHETIC_AUDIO,
        format: 'm4a',
        durationMs: 4200,
      });
      expect(store.getState()).toEqual({ pending: null, sendingOrigin: null });
      expect(fileSystem.getRetainedAudio()).toBeNull();
      expect(fileSystem.getRetainedMetadata()).toBeNull();
    });

    it('allows only one send at a time and rejects discard while sending', async () => {
      const { fileSystem, store } = await createHarnessWithPending();
      const sendDeferred = createDeferred<void>();
      const send = jest.fn(() => sendDeferred.promise);

      const firstSend = store.sendPending(send);
      await Promise.resolve();
      await Promise.resolve();

      expect(store.getState().sendingOrigin).toBe('transcribe');
      await expect(store.sendPending(send)).resolves.toEqual({ status: 'unavailable' });
      expect(store.discard()).toBe(false);
      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);

      sendDeferred.resolve();
      await expect(firstSend).resolves.toEqual({ status: 'sent' });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('records the unknown outcome on disk before the request, so a crash cannot hide it', async () => {
      const { fileSystem, store } = await createHarnessWithPending();
      const sendDeferred = createDeferred<void>();
      let metadataWhileSending: unknown;

      const sending = store.sendPending(async () => {
        metadataWhileSending = JSON.parse(fileSystem.getRetainedMetadata() ?? '');
        await sendDeferred.promise;
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(metadataWhileSending).toMatchObject({ reason: 'uncertain' });

      // A new process reading the same files must be told the outcome is unknown.
      const afterCrash = createPendingRecordingStore({ fileSystem, now: () => START_TIME + 1000 });
      afterCrash.restore();
      expect(afterCrash.getState().pending).toMatchObject({ reason: 'uncertain' });

      sendDeferred.resolve();
      await sending;
    });

    it('keeps the recording and reclassifies it when the send fails again', async () => {
      const { advanceTime, fileSystem, store } = await createHarnessWithPending();
      advanceTime(60_000);

      await expect(
        store.sendPending(async () => {
          throw networkError;
        }),
      ).resolves.toEqual({ status: 'failed', error: networkError });

      // Retention is counted from the first failure, so retrying never extends it.
      expect(store.getState()).toEqual({
        pending: {
          origin: 'transcribe',
          reason: 'uncertain',
          durationMs: 4200,
          retainedAt: START_TIME,
          expiresAt: START_TIME + PENDING_RECORDING_MAX_AGE_MS,
          message: 'Network connection to OpenRouter failed.',
        },
        sendingOrigin: null,
      });
      expect(fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
      expect(JSON.parse(fileSystem.getRetainedMetadata() ?? '')).toMatchObject({
        reason: 'uncertain',
        retainedAt: START_TIME,
      });

      await expect(
        store.sendPending(async () => {
          throw missingTokenError;
        }),
      ).resolves.toEqual({ status: 'failed', error: missingTokenError });
      expect(store.getState().pending).toMatchObject({ reason: 'not_sent' });
    });

    it('deletes an expired recording instead of sending it', async () => {
      const { advanceTime, fileSystem, store } = await createHarnessWithPending();
      const send = jest.fn(async () => undefined);
      advanceTime(PENDING_RECORDING_MAX_AGE_MS);

      await expect(store.sendPending(send)).resolves.toEqual({ status: 'unavailable' });

      expect(send).not.toHaveBeenCalled();
      expect(store.getState().pending).toBeNull();
      expect(fileSystem.getRetainedAudio()).toBeNull();
    });

    it('drops a recording that can no longer be read, without sending anything', async () => {
      const capture = jest.fn();
      configureErrorReporting(capture);
      const { fileSystem, store } = await createHarnessWithPending();
      const send = jest.fn(async () => undefined);
      fileSystem.failNext('readAudioBase64');

      await expect(store.sendPending(send)).resolves.toEqual({ status: 'unavailable' });

      expect(send).not.toHaveBeenCalled();
      expect(store.getState()).toEqual({ pending: null, sendingOrigin: null });
      expect(fileSystem.getRetainedAudio()).toBeNull();
      expect(capture.mock.calls[0][1]).toEqual({
        operation: 'pendingRecordingStore.readAudio',
        category: 'unknown',
      });
    });

    it('stops offering a sent recording even when its file resists deletion', async () => {
      const capture = jest.fn();
      configureErrorReporting(capture);
      const { fileSystem, store } = await createHarnessWithPending();
      const send = jest.fn(async () => {
        fileSystem.failNext('deleteAll');
      });

      await expect(store.sendPending(send)).resolves.toEqual({ status: 'sent' });

      expect(store.getState().pending).toBeNull();
      expect(capture.mock.calls.map(([, diagnostics]) => diagnostics.operation)).toEqual([
        'pendingRecordingStore.deleteSent',
      ]);
    });

    it('does nothing when no recording is kept', async () => {
      const { store } = createHarness();
      const send = jest.fn(async () => undefined);

      await expect(store.sendPending(send)).resolves.toEqual({ status: 'unavailable' });
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('discard', () => {
    it('deletes the audio and its metadata', async () => {
      const { fileSystem, store } = createHarness();
      await store.retain(createRecordedAudio(), { origin: 'transcribe', reason: 'uncertain' });

      expect(store.discard()).toBe(true);

      expect(store.getState().pending).toBeNull();
      expect(fileSystem.getRetainedAudio()).toBeNull();
      expect(fileSystem.getRetainedMetadata()).toBeNull();
    });

    it('keeps offering the recording when deletion fails, so discard can be repeated', async () => {
      const capture = jest.fn();
      configureErrorReporting(capture);
      const { fileSystem, store } = createHarness();
      await store.retain(createRecordedAudio(), { origin: 'transcribe', reason: 'uncertain' });
      fileSystem.failNext('deleteAll');

      expect(store.discard()).toBe(false);
      expect(store.getState().pending).not.toBeNull();
      expect(capture.mock.calls[0][1]).toEqual({
        operation: 'pendingRecordingStore.discard',
        category: 'unknown',
      });

      expect(store.discard()).toBe(true);
      expect(fileSystem.getRetainedAudio()).toBeNull();
    });
  });

  it('reports handled failures with fixed labels only, never content', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const { fileSystem, store } = createHarness();
    // The reporter de-duplicates by error object, so each failure gets its own.
    const createPrivateError = () =>
      Object.assign(
        new Error('sk-or-v1-secret PRIVATE TRANSCRIPT BASE64_PRIVATE_AUDIO clipboard text'),
        { payload: { text: 'PRIVATE TRANSCRIPT' }, uri: RECORDED_URI },
      );

    await store.sendRecorded(createRecordedAudio(), {
      origin: 'transcribe',
      send: async () => {
        throw createPrivateError();
      },
    });
    fileSystem.failNext('writeMetadata', createPrivateError());
    await store.sendPending(async () => {
      throw createAppError('timeout', 'OpenRouter request timed out.', {
        provider: 'openrouter',
        retryable: true,
        delivery: 'uncertain',
        cause: { httpStatus: 504, payload: 'PRIVATE TRANSCRIPT' },
      });
    });

    const serialized = JSON.stringify(
      capture.mock.calls.map(([error, diagnostics]) => [error.message, diagnostics]),
    );
    expect(serialized).not.toMatch(/sk-or|PRIVATE|BASE64|clipboard|file:|recording-1/);
    expect(capture.mock.calls.map(([, diagnostics]) => diagnostics)).toEqual([
      { operation: 'pendingRecordingStore.sendRecorded', category: 'unknown' },
      { operation: 'pendingRecordingStore.markInFlight', category: 'unknown' },
      {
        operation: 'pendingRecordingStore.sendPending',
        category: 'timeout',
        provider: 'openrouter',
        retryable: true,
        delivery: 'uncertain',
        httpStatus: 504,
      },
    ]);
  });
});
