/**
 * Regression tests taken from the independent review of the first Phase 1 candidate (d242fc0).
 * Each case keeps the reviewer's synthetic scenario and steps; the reviewer's assertions proved
 * the defect, and the assertions here prove the corrected behaviour. Everything is synthetic:
 * no microphone, device file, key store, or network is touched.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';

import { AppShell } from '../App';
import {
  createPendingRecordingStore,
  PENDING_RECORDING_MAX_AGE_MS,
} from '../audio/pendingRecordingStore';
import {
  createRecordingRecoveryHarness,
  SYNTHETIC_AUDIO,
  SYNTHETIC_RECORDED_URI,
  SYNTHETIC_START_TIME,
  type RecordingRecoveryHarness,
} from '../audio/test/recordingRecoveryHarness';
import { createAppError } from '../domain/errors';
import { HISTORY_SAVE_FAILED_MESSAGE } from '../flows/transcriptionFlow';
import type { FlowTextResult } from '../flows/types';
import { configureErrorReporting } from '../observability/errorReporting';
import {
  createAppDependencies,
  createRecordFlowProcessors,
  createTranslateProcessors,
  type AppDependencies,
} from '../runtime/appDependencies';
import { createSpeechResultInbox } from '../runtime/speechResultInbox';
import TranslateScreen from '../screens/TranslateScreen';
import {
  createDemoHistoryRepository,
  createDemoSettingsRepository,
} from '../storage/demoAppRepositories';
import { createSecureTokenStore } from '../storage/secureTokenStore';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return { promise, resolve, reject };
}

async function flushMicrotasks(count = 20): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

function createMemorySecureStore(initialToken: string | null = 'sk-or-v1-synthetic') {
  const map = new Map<string, string>();
  if (initialToken !== null) {
    map.set('openrouter_token', initialToken);
  }

  return {
    getItemAsync: async (key: string) => map.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      map.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      map.delete(key);
    },
  };
}

type SyntheticProvider = Parameters<typeof createRecordFlowProcessors>[0]['provider'] &
  Parameters<typeof createTranslateProcessors>[0]['provider'];

function createAppUnderTest(harness: RecordingRecoveryHarness, provider: SyntheticProvider) {
  const historyRepository = createDemoHistoryRepository();
  const tokenStore = createSecureTokenStore(createMemorySecureStore());
  const dependencies: AppDependencies = {
    historyRepository,
    settingsRepository: createDemoSettingsRepository(),
    tokenStore,
    recordFlowProcessors: createRecordFlowProcessors({ historyRepository, provider }),
    translateProcessors: createTranslateProcessors({ provider }),
    pendingRecordingStore: harness.pendingRecordingStore,
    speechResultInbox: createSpeechResultInbox(),
    isProviderConfigured: tokenStore.hasToken,
  };

  return { dependencies, historyRepository };
}

let restoreAppState: (() => void) | undefined;

function captureAllAppStateListeners() {
  const original = AppState.addEventListener;
  const listeners = new Set<(state: AppStateStatus) => void>();
  AppState.addEventListener = ((_type: string, handler: (state: AppStateStatus) => void) => {
    listeners.add(handler);

    return {
      remove: () => {
        listeners.delete(handler);
      },
    };
  }) as unknown as typeof AppState.addEventListener;
  restoreAppState = () => {
    AppState.addEventListener = original;
  };

  return {
    count: () => listeners.size,
    emit: (state: AppStateStatus) => {
      for (const listener of [...listeners]) {
        listener(state);
      }
    },
  };
}

afterEach(() => {
  restoreAppState?.();
  restoreAppState = undefined;
  configureErrorReporting(undefined);
});

describe('Phase 1 independent review regressions', () => {
  it('REPRO 1: leaving Transcribe while Try again is running saves the paid transcript once and shows it on return', async () => {
    const harness = createRecordingRecoveryHarness();
    const retryDeferred = createDeferred<FlowTextResult>();
    const provider = {
      transcribeAudio: jest
        .fn()
        .mockRejectedValueOnce(
          createAppError('payment_required', 'OpenRouter account credits are required.', {
            provider: 'openrouter',
            retryable: false,
            delivery: 'rejected',
          }),
        )
        .mockImplementationOnce(() => retryDeferred.promise),
      cleanupTranscript: jest.fn(async ({ text }: { text: string }) => ({
        text: `Cleaned: ${text}`,
        modelId: 'openai/gpt-4.1-mini',
      })),
      translateText: jest.fn(),
    };
    const { dependencies, historyRepository } = createAppUnderTest(harness, provider);
    const createHistorySpy = jest.spyOn(historyRepository, 'createHistoryItem');

    render(<AppShell dependencies={dependencies} recordingController={harness.recordingController} />);

    // 1. Record and stop -> rejected with 402 -> kept on the device.
    fireEvent.press(await screen.findByRole('button', { name: 'Tap to record' }));
    fireEvent.press(await screen.findByRole('button', { name: 'Stop recording' }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();

    // 2. Try again starts sendPending while the recorder itself is idle.
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(provider.transcribeAudio).toHaveBeenCalledTimes(2);
    });
    expect(harness.recordingController.getState().status).toBe('idle');
    expect(harness.pendingRecordingStore.getState().sendingOrigin).toBe('transcribe');

    // 3. The user switches to History while the retry is in flight.
    fireEvent.press(screen.getByRole('tab', { name: 'History' }));

    // 4. OpenRouter succeeds, and the request is billed.
    await act(async () => {
      retryDeferred.resolve({ text: 'Paid retry transcript', modelId: 'openai/whisper-large-v3-turbo' });
      await retryDeferred.promise;
      await flushMicrotasks();
    });

    // FIXED: saved once, the recording is gone, and nothing invites a second paid request.
    await waitFor(() => {
      expect(createHistorySpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(harness.pendingRecordingStore.getState()).toEqual({ pending: null, sendingOrigin: null });
    });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();

    fireEvent.press(screen.getByRole('tab', { name: 'Transcribe' }));
    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toContain('Paid retry transcript');
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(provider.transcribeAudio).toHaveBeenCalledTimes(2);
    expect(createHistorySpy).toHaveBeenCalledTimes(1);
  }, 15000);

  it('REPRO 2: a failed history write still shows the paid transcript and never offers Send again', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const harness = createRecordingRecoveryHarness();
    const provider = {
      transcribeAudio: jest.fn(async () => ({
        text: 'Paid transcript before DB failure',
        modelId: 'openai/whisper-large-v3-turbo',
      })),
      cleanupTranscript: jest.fn(async ({ text }: { text: string }) => ({
        text,
        modelId: 'openai/gpt-4.1-mini',
      })),
      translateText: jest.fn(),
    };
    const { dependencies, historyRepository } = createAppUnderTest(harness, provider);
    jest
      .spyOn(historyRepository, 'createHistoryItem')
      .mockRejectedValueOnce(new Error('SQLITE_FULL: database or disk is full'));

    render(<AppShell dependencies={dependencies} recordingController={harness.recordingController} />);

    fireEvent.press(await screen.findByRole('button', { name: 'Tap to record' }));
    fireEvent.press(await screen.findByRole('button', { name: 'Stop recording' }));

    // FIXED: the transcript is on screen with an honest notice, and the recording is deleted.
    expect(await screen.findByText(HISTORY_SAVE_FAILED_MESSAGE)).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Paid transcript before DB failure');
    expect(screen.queryByText('Saved to history')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();

    // The storage failure is reported, without the transcript or the raw database message.
    expect(
      capture.mock.calls.some(
        ([, diagnostics]) => diagnostics.operation === 'transcriptionFlow.createHistoryItem',
      ),
    ).toBe(true);
    expect(JSON.stringify(capture.mock.calls)).not.toMatch(/Paid transcript|SQLITE/);
  });

  it('REPRO 3: a process death during the first send leaves the recording recoverable and marked as possibly sent', async () => {
    const harness = createRecordingRecoveryHarness();
    const inFlight = createDeferred<void>();
    harness.fileSystem.addRecordedFile(SYNTHETIC_RECORDED_URI, SYNTHETIC_AUDIO);

    // Start the first send; it never settles (the OS kills the app mid-upload).
    void harness.pendingRecordingStore.sendRecorded(
      { uri: SYNTHETIC_RECORDED_URI, base64Audio: SYNTHETIC_AUDIO, format: 'm4a', durationMs: 5000 },
      {
        origin: 'transcribe',
        send: () => inFlight.promise,
      },
    );
    await flushMicrotasks(5);

    // Cold launch after the kill.
    const nextLaunchStore = createPendingRecordingStore({
      fileSystem: harness.fileSystem,
      now: () => SYNTHETIC_START_TIME + 5_000,
    });
    nextLaunchStore.restore();

    // FIXED: the recording is offered again, with the warning that it may already be processed,
    // and no stray temp file is left outside the kept-recording folder.
    expect(nextLaunchStore.getState().pending).toMatchObject({
      origin: 'transcribe',
      reason: 'uncertain',
      durationMs: 5000,
    });
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.fileSystem.hasRecordedFile(SYNTHETIC_RECORDED_URI)).toBe(false);
  });

  it.each(['History', 'Settings'])(
    'REPRO 4: the foreground retention sweep runs while the %s tab is open',
    async (tabName) => {
      const appState = captureAllAppStateListeners();
      const harness = createRecordingRecoveryHarness();
      await harness.keepRecording({ origin: 'transcribe', reason: 'uncertain' });
      const provider = {
        transcribeAudio: jest.fn(),
        cleanupTranscript: jest.fn(),
        translateText: jest.fn(),
      };
      const { dependencies } = createAppUnderTest(harness, provider);

      render(<AppShell dependencies={dependencies} recordingController={harness.recordingController} />);
      fireEvent.press(screen.getByRole('tab', { name: tabName }));
      await act(async () => {
        await flushMicrotasks();
      });

      // FIXED: the app shell listens on every tab.
      expect(appState.count()).toBeGreaterThan(0);

      harness.advanceTime(PENDING_RECORDING_MAX_AGE_MS + 1000);
      await act(async () => {
        appState.emit('active');
        await flushMicrotasks();
      });

      expect(harness.fileSystem.getRetainedAudio()).toBeNull();
      expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
      expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    },
  );

  it('REPRO 5: sendPending sends nothing when the in-flight mark cannot be written', async () => {
    const harness = createRecordingRecoveryHarness();
    await harness.keepRecording({ origin: 'transcribe', reason: 'not_sent' });
    const send = jest.fn(async () => undefined);

    // Fail the pre-send "uncertain" metadata write.
    harness.fileSystem.failNext('writeMetadata');

    const outcome = await harness.pendingRecordingStore.sendPending(send);

    // FIXED: no paid request left the device, so "Nothing was sent" on disk is still true.
    expect(outcome).toEqual({ status: 'not_started' });
    expect(send).not.toHaveBeenCalled();
    expect(JSON.parse(harness.fileSystem.getRetainedMetadata() ?? '')).toMatchObject({
      reason: 'not_sent',
    });
    expect(harness.pendingRecordingStore.getState()).toMatchObject({
      pending: { reason: 'not_sent' },
      sendingOrigin: null,
    });

    const afterCrash = createPendingRecordingStore({
      fileSystem: harness.fileSystem,
      now: () => SYNTHETIC_START_TIME + 2_000,
    });
    afterCrash.restore();
    expect(afterCrash.getState().pending).toMatchObject({ reason: 'not_sent' });

    // The next attempt, with a working write, marks first and then sends.
    const secondSend = jest.fn(async () => {
      expect(JSON.parse(harness.fileSystem.getRetainedMetadata() ?? '')).toMatchObject({
        reason: 'uncertain',
      });
    });
    await expect(harness.pendingRecordingStore.sendPending(secondSend)).resolves.toEqual({
      status: 'sent',
    });
    expect(secondSend).toHaveBeenCalledTimes(1);
  });

  it('REPRO 6: a second automatic stop on Translate is transcribed even when the file name repeats', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = {
      transcribe: jest.fn(async () => ({ text: 'Clip text', modelId: 'stt' })),
      translate: jest.fn(),
    };
    render(
      <TranslateScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordingController={harness.recordingController}
        translateProcessors={processors}
      />,
    );

    // First 3 minute automatic stop.
    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    await screen.findByRole('button', { name: 'Stop recording' });
    await act(async () => {
      harness.timer.fire();
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(processors.transcribe).toHaveBeenCalledTimes(1);
    });

    // Second automatic stop reuses the same URI.
    fireEvent.press(await screen.findByRole('button', { name: 'Speak' }));
    await screen.findByRole('button', { name: 'Stop recording' });
    await act(async () => {
      harness.timer.fire();
      await flushMicrotasks();
    });

    // FIXED: it is transcribed, not left stopped and silent.
    await waitFor(() => {
      expect(processors.transcribe).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Clip text Clip text');
    });
    expect(harness.recordingController.getState()).not.toMatchObject({
      stopReason: 'max_duration',
    });
  });

  it('REPRO 7: a late manual Stop after a fast failure shows and reports no spurious error', async () => {
    const harness = createRecordingRecoveryHarness();
    const stopGate = createDeferred<void>();
    const lateStopController = {
      ...harness.recordingController,
      stop: async () => {
        const audio = await harness.recordingController.stop();
        await stopGate.promise;

        return audio;
      },
    };
    const processors = {
      transcribe: jest.fn(async () => {
        throw createAppError('unknown', 'MAI-Transcribe 1.5 incompatible', {
          provider: 'openrouter',
          retryable: false,
          delivery: 'not_sent',
        });
      }),
      translate: jest.fn(),
    };
    const capture = jest.fn();
    configureErrorReporting(capture);

    render(
      <TranslateScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordingController={lateStopController}
        translateProcessors={processors}
      />,
    );

    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      harness.timer.fire();
      fireEvent.press(stopButton);
      await flushMicrotasks();
    });

    // The first run already failed fast and kept the audio; the controller is idle.
    expect(await screen.findByText('Recording kept on this device')).toBeTruthy();

    // The manual stop continuation resumes and finds nothing left to process.
    await act(async () => {
      stopGate.resolve();
      await flushMicrotasks();
    });

    // FIXED: nothing extra is shown or reported, and nothing was sent twice.
    expect(screen.queryByText('No stopped recording to process.')).toBeNull();
    expect(
      capture.mock.calls.some(
        ([, diagnostics]) => diagnostics.operation === 'TranslateScreen.transcribeStoppedRecording',
      ),
    ).toBe(false);
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Recording kept on this device')).toBeTruthy();
  });

  it('BLOCKER 3: leaving Translate while speech is being transcribed puts the text in the box on return', async () => {
    const harness = createRecordingRecoveryHarness();
    const speechDeferred = createDeferred<FlowTextResult>();
    const provider = {
      transcribeAudio: jest.fn(() => speechDeferred.promise),
      cleanupTranscript: jest.fn(),
      translateText: jest.fn(),
    };
    const { dependencies, historyRepository } = createAppUnderTest(harness, provider);
    const createHistorySpy = jest.spyOn(historyRepository, 'createHistoryItem');

    render(<AppShell dependencies={dependencies} recordingController={harness.recordingController} />);
    fireEvent.press(screen.getByRole('tab', { name: 'Translate' }));
    fireEvent.press(await screen.findByRole('button', { name: 'Speak' }));
    fireEvent.press(await screen.findByRole('button', { name: 'Stop recording' }));
    await waitFor(() => {
      expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    });

    fireEvent.press(screen.getByRole('tab', { name: 'Settings' }));
    await act(async () => {
      speechDeferred.resolve({ text: 'Paid spoken words', modelId: 'openai/whisper-large-v3-turbo' });
      await speechDeferred.promise;
      await flushMicrotasks();
    });

    await waitFor(() => {
      expect(harness.pendingRecordingStore.getState()).toEqual({ pending: null, sendingOrigin: null });
    });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();

    fireEvent.press(screen.getByRole('tab', { name: 'Translate' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Paid spoken words');
    });
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    // Speech for Translate is only text for the box: nothing is translated or saved on its own.
    expect(provider.translateText).not.toHaveBeenCalled();
    expect(createHistorySpy).not.toHaveBeenCalled();
  }, 15000);

  it.each([
    ['the recording cannot be moved into the kept-recording folder', 'moveAudioIntoPlace', 1],
    ['the possibly-sent mark cannot be written', 'writeMetadata', 1],
    ['nothing at all can be written', 'writeMetadata', 2],
  ] as const)(
    'RE-REVIEW: no request reaches the provider when %s before the first send',
    async (_name, operation, times) => {
      const harness = createRecordingRecoveryHarness();
      const provider = {
        transcribeAudio: jest.fn(async () => ({ text: 'Must not be requested', modelId: 'stt' })),
        cleanupTranscript: jest.fn(),
        translateText: jest.fn(),
      };
      const { dependencies, historyRepository } = createAppUnderTest(harness, provider);
      const createHistorySpy = jest.spyOn(historyRepository, 'createHistoryItem');

      render(<AppShell dependencies={dependencies} recordingController={harness.recordingController} />);
      harness.fileSystem.failNext(operation, undefined, times);
      fireEvent.press(await screen.findByRole('button', { name: 'Tap to record' }));
      fireEvent.press(await screen.findByRole('button', { name: 'Stop recording' }));

      // The user is told, in the app's own words, that nothing was sent.
      expect(await screen.findByText(/[Nn]othing was sent to OpenRouter/)).toBeTruthy();
      expect(provider.transcribeAudio).not.toHaveBeenCalled();
      expect(createHistorySpy).not.toHaveBeenCalled();

      // A crash at this point leaves nothing that claims, or hides, a paid request.
      const nextLaunch = createPendingRecordingStore({
        fileSystem: harness.fileSystem,
        now: () => SYNTHETIC_START_TIME + 5_000,
      });
      nextLaunch.restore();
      expect(nextLaunch.getState().pending?.reason ?? 'not_sent').toBe('not_sent');
      expect(provider.transcribeAudio).not.toHaveBeenCalled();
    },
  );

  it('VERIFICATION: the assembled client sends a failed 500 once and never retries it on its own', async () => {
    const secureStore = createMemorySecureStore('sk-or-v1-synthetic-token');
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: { code: 'err' } }) });
    const deps = createAppDependencies({
      fetch: fetchMock,
      historyRepository: createDemoHistoryRepository(),
      secureStore,
      settingsRepository: createDemoSettingsRepository(),
    });

    await expect(
      deps.recordFlowProcessors.runTranscription({
        audio: { uri: SYNTHETIC_RECORDED_URI, base64Audio: SYNTHETIC_AUDIO, format: 'm4a' },
        sourceLanguageId: 'english',
        modelPresetId: 'balanced',
        cleanupEnabled: false,
      }),
    ).rejects.toMatchObject({ category: 'provider_unavailable', delivery: 'uncertain' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
