import * as Sentry from '@sentry/react-native';
import { createAppError } from '../../domain/errors';
import { configureErrorReporting, reportError } from '../errorReporting';
import { initializeSentry, scrubErrorEvent } from '../sentry';
import { runTranscriptionFlow } from '../../flows/transcriptionFlow';
import { createTemporaryAudioFileCleanup } from '../../audio/fileCleanup';
import { createSpeechPlayer } from '../../speech/speechPlayer';

afterEach(() => {
  configureErrorReporting(undefined);
  delete process.env.EXPO_PUBLIC_SENTRY_DSN;
  jest.clearAllMocks();
});

it('reports safe HTTP diagnostics once, excluding the original message and payload', () => {
  const capture = jest.fn();
  configureErrorReporting(capture);
  const error = createAppError('unknown', 'private transcript sk-or-v1-secret', {
    provider: 'openrouter', cause: { httpStatus: 400, payload: 'BASE64_PRIVATE_AUDIO' },
  });
  reportError(error, 'client.executeWithRetries');
  reportError(error, 'RecordScreen.process');
  expect(capture).toHaveBeenCalledTimes(1);
  const [safeError, diagnostics] = capture.mock.calls[0];
  expect(safeError.message).toBe('client.executeWithRetries failed (unknown).');
  expect(diagnostics).toEqual({ operation: 'client.executeWithRetries', category: 'unknown',
    provider: 'openrouter', httpStatus: 400 });
  expect(JSON.stringify(diagnostics)).not.toMatch(/private|secret|BASE64/);
});

it('reports the fixed delivery outcome and drops any value outside the allowlist', () => {
  const capture = jest.fn();
  configureErrorReporting(capture);
  reportError(createAppError('timeout', 'private transcript', {
    provider: 'openrouter', retryable: true, delivery: 'uncertain',
  }), 'pendingRecordingStore.sendPending');
  reportError({ category: 'unknown', message: 'private transcript',
    delivery: 'sk-or-v1-secret BASE64_PRIVATE_AUDIO' }, 'pendingRecordingStore.sendRecorded');
  expect(capture.mock.calls[0][1]).toEqual({ operation: 'pendingRecordingStore.sendPending',
    category: 'timeout', provider: 'openrouter', retryable: true, delivery: 'uncertain' });
  expect(capture.mock.calls[1][1]).toEqual({
    operation: 'pendingRecordingStore.sendRecorded', category: 'unknown' });
  expect(JSON.stringify(capture.mock.calls)).not.toMatch(/private|secret|BASE64/);
});

it('keeps only a well-formed delivery tag when scrubbing an event', () => {
  const kept = scrubErrorEvent({ type: undefined, tags: { operation: 'client.executeWithRetries',
    category: 'timeout', delivery: 'uncertain' } });
  expect(kept.tags).toEqual({ operation: 'client.executeWithRetries', category: 'timeout',
    delivery: 'uncertain' });
  const dropped = scrubErrorEvent({ type: undefined, tags: { delivery: 'private transcript text' } });
  expect(dropped.tags).toEqual({});
});

it('records distinct failures and never lets a broken reporting sink interrupt recovery', () => {
  const capture = jest.fn(() => { throw new Error('reporter unavailable'); });
  configureErrorReporting(capture);
  expect(() => reportError(new Error('private text'), 'settingsRepository.parseSettingValue')).not.toThrow();
  expect(() => reportError(new Error('private text'), 'settingsRepository.parseSettingValue')).not.toThrow();
  expect(capture).toHaveBeenCalledTimes(2);
});

it('does not treat expected cancellation as an error', () => {
  const capture = jest.fn(); configureErrorReporting(capture);
  const error = new Error('cancelled'); error.name = 'StaleOpenRouterOperationError';
  reportError(error, 'translation.run');
  expect(capture).not.toHaveBeenCalled();
});

it('scrubs automatic errors, props, contexts, breadcrumbs, frame locals, and user details', () => {
  const secret = 'PRIVATE_CONTENT_API_KEY';
  const result = scrubErrorEvent({ type: undefined, event_id: 'test', release: 'saycopy@1.1.1',
    dist: '12', message: secret, user: { email: secret }, extra: { props: secret },
    contexts: { response: { text: secret } }, request: { headers: { Authorization: secret } },
    breadcrumbs: [{ message: secret }], tags: { transcript: secret },
    exception: { values: [{ value: secret, stacktrace: { frames: [{
      filename: 'file:///private/user/index.bundle?token='+secret, function: secret,
      vars: { audio: secret }, context_line: secret, lineno: 42, colno: 9,
    }] } }] },
    debug_meta: { images: [{ type: 'sourcemap', code_file: 'file:///private/index.bundle',
      debug_id: '12345678-1234-1234-1234-123456789012' }] },
  });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(result.exception?.values?.[0].stacktrace?.frames?.[0]).toEqual({
    filename: 'index.bundle', lineno: 42, colno: 9, in_app: undefined,
  });
  expect(result.debug_meta?.images?.[0]).toMatchObject({ code_file: 'index.bundle' });
  expect(result.release).toBe('saycopy@1.1.1'); expect(result.dist).toBe('12');
});

it('configures unsampled error reporting, disabled content capture, and the SDK sink', () => {
  process.env.EXPO_PUBLIC_SENTRY_DSN = 'https://public@example.ingest.sentry.io/1';
  initializeSentry();
  expect(Sentry.init).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 1,
    sendDefaultPii: false, maxBreadcrumbs: 0, tracesSampleRate: 0,
    attachScreenshot: false, attachViewHierarchy: false, beforeSend: scrubErrorEvent }));
  reportError(new Error('private original'), 'settingsRepository.parseSettingValue');
  expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
    tags: { operation: 'settingsRepository.parseSettingValue', category: 'unknown' },
  });
});

it('reports Light cleanup failure while saving the original transcript', async () => {
  const capture = jest.fn(); configureErrorReporting(capture);
  const createHistoryItem = jest.fn(async (input) => ({ id: 'history', ...input }));
  const result = await runTranscriptionFlow({
    provider: { transcribeAudio: async () => ({ text: 'private transcript' }),
      cleanupTranscript: async () => { throw new Error('private provider response'); } },
    historyRepository: { createHistoryItem },
  }, { audio: { base64Audio: 'private audio', format: 'm4a' }, sourceLanguageId: 'auto',
    modelPresetId: 'balanced', cleanupEnabled: true });
  expect(result.status).toBe('cleanup_failed');
  expect(createHistoryItem).toHaveBeenCalledWith(expect.objectContaining({ primaryText: 'private transcript' }));
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture.mock.calls[0][0].message).not.toContain('private');
});

it('reports best-effort temporary deletion failure without throwing or including the file path', async () => {
  const capture = jest.fn(); configureErrorReporting(capture);
  const cleanup = createTemporaryAudioFileCleanup({ deleter: {
    deleteAsync: () => { throw new Error('private path'); },
  } });
  await expect(cleanup.cleanup({ uri: 'file:///private/recording.m4a' })).resolves.toBeUndefined();
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture.mock.calls[0][0].message).not.toContain('private');
});

it('reports asynchronous system speech failures', async () => {
  const capture = jest.fn(); configureErrorReporting(capture);
  const speak = jest.fn();
  await createSpeechPlayer({ stop: async () => undefined, getAvailableVoicesAsync: async () => [],
    speak }).speak('private translation', 'spanish');
  speak.mock.calls[0][1].onError(new Error('private speech failure'));
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture.mock.calls[0][0].message).toBe('speechPlayer.speak failed (unknown).');
});

it('rejects content even when it looks like a valid diagnostic label or basename', () => {
  const capture = jest.fn();
  configureErrorReporting(capture);
  reportError(new Error('CANARY_TRANSCRIPT'), 'CANARY_KEY');
  expect(capture.mock.calls[0][0].message).toBe('application failed (unknown).');
  expect(capture.mock.calls[0][1].operation).toBe('application');

  const result = scrubErrorEvent({
    type: undefined,
    tags: { operation: 'CANARY_KEY', category: 'CANARY_AUDIO', provider: 'CANARY_TRANSCRIPT',
      retryable: 'CANARY_TRANSLATION', httpStatus: 'CANARY_CLIPBOARD', delivery: 'CANARY_USER' },
    exception: { values: [{ mechanism: { type: 'CANARY_USER', handled: false },
      stacktrace: { frames: [{ filename: '/private/CANARY_AUDIO.bundle' }] } }] },
    debug_meta: { images: [{ type: 'sourcemap', code_file: 'CANARY_KEY',
      debug_id: '12345678-1234-1234-1234-123456789012' }] },
  });
  expect(result.tags).toEqual({});
  expect(result.exception?.values?.[0].mechanism).toEqual({ type: 'generic', handled: false });
  expect(JSON.stringify(result)).not.toContain('CANARY');
});

it('preserves bounded provider diagnostics and mobile bundle locations', () => {
  const result = scrubErrorEvent({ type: undefined,
    tags: { operation: 'client.executeWithRetries', category: 'rate_limited',
      delivery: 'rejected', provider: 'openrouter', retryable: true, httpStatus: 429 },
    exception: { values: [{ stacktrace: { frames: [
      { filename: 'app:///main.jsbundle' }, { filename: 'app:///index.android.bundle' },
    ] } }] },
  });
  expect(result.tags).toEqual({ operation: 'client.executeWithRetries', category: 'rate_limited',
    delivery: 'rejected', provider: 'openrouter', retryable: 'true', httpStatus: '429' });
  expect(result.exception?.values?.[0].stacktrace?.frames?.map(frame => frame.filename))
    .toEqual(['main.jsbundle', 'index.android.bundle']);
});
