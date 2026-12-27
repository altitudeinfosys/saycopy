import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';

import {
  PENDING_RECORDING_MAX_AGE_MS,
  RECORDING_NOT_STORED_MESSAGE,
} from '../../audio/pendingRecordingStore';
import {
  createRecordingRecoveryHarness as createHarness,
  SYNTHETIC_AUDIO,
  SYNTHETIC_RECORDED_URI as RECORDED_URI,
} from '../../audio/test/recordingRecoveryHarness';
import { createAppError } from '../../domain/errors';
import type { HistoryItem } from '../../domain/history';
import {
  HISTORY_SAVE_FAILED_MESSAGE,
  type TranscriptionFlowResult,
} from '../../flows/transcriptionFlow';
import type { TranscriptionProvider, TranslationProvider } from '../../flows/types';
import { configureErrorReporting } from '../../observability/errorReporting';
import {
  createRecordFlowProcessors,
  type RecordFlowProcessors,
} from '../../runtime/appDependencies';
import { createSpeechResultInbox } from '../../runtime/speechResultInbox';
import type { HistoryRepository } from '../../storage/sqlite/historyRepository';
import RecordScreen from '../RecordScreen';

const missingTokenError = createAppError('missing_token', 'OpenRouter API token is required.', {
  provider: 'openrouter',
  retryable: false,
  delivery: 'not_sent',
});
const networkError = createAppError(
  'network_unavailable',
  'Network connection to OpenRouter failed.',
  { provider: 'openrouter', retryable: true, delivery: 'uncertain' },
);
const paymentError = createAppError('payment_required', 'OpenRouter account credits are required.', {
  provider: 'openrouter',
  retryable: false,
  delivery: 'rejected',
});

function createDeferred<T>() {
  let reject!: (reason?: unknown) => void;
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return { promise, reject, resolve };
}

async function flushMicrotasks(count = 20): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

function createSuccessResult(transcript = 'Recovered transcript.'): TranscriptionFlowResult {
  return {
    status: 'success',
    transcript,
    historyItem: {
      id: 'recovered-transcript',
      mode: 'transcribe',
      sourceType: 'voice',
      sourceLanguageId: 'auto',
      transcript,
      createdAt: '2026-12-27T10:00:00.000Z',
      updatedAt: '2026-12-27T10:00:00.000Z',
    },
  };
}

function createProcessors(
  runTranscription: jest.MockedFunction<RecordFlowProcessors['runTranscription']>,
): RecordFlowProcessors {
  return {
    runTranscription,
    runTranslation: jest.fn(async () => {
      throw new Error('Unexpected runTranslation call');
    }),
  };
}

function createRunTranscription() {
  return jest.fn<
    ReturnType<RecordFlowProcessors['runTranscription']>,
    Parameters<RecordFlowProcessors['runTranscription']>
  >();
}

async function recordAndStop() {
  fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));
  fireEvent.press(await screen.findByRole('button', { name: 'Stop recording' }));
}

let restoreAppState: (() => void) | undefined;

/**
 * Replaces the jest AppState mock's listener registration for one test. Assigned directly rather
 * than with jest.spyOn: spying on an existing mock and restoring it would strip the mock's own
 * implementation for every later test.
 */
function captureAppStateListener() {
  const original = AppState.addEventListener;
  let listener: ((state: AppStateStatus) => void) | undefined;

  AppState.addEventListener = ((_type: string, handler: (state: AppStateStatus) => void) => {
    listener = handler;

    return { remove: jest.fn() };
  }) as unknown as typeof AppState.addEventListener;
  restoreAppState = () => {
    AppState.addEventListener = original;
  };

  return {
    emit(state: AppStateStatus) {
      if (!listener) {
        throw new Error('The screen did not subscribe to AppState changes.');
      }

      listener(state);
    },
  };
}

afterEach(() => {
  restoreAppState?.();
  restoreAppState = undefined;
  configureErrorReporting(undefined);
});

describe('RecordScreen recording recovery', () => {
  it('keeps a recording that could not be transcribed and transcribes it on Try again', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription()
      .mockRejectedValueOnce(missingTokenError)
      .mockResolvedValueOnce(createSuccessResult());

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();

    expect(await screen.findByText('Recording kept on this device')).toBeTruthy();
    const explanation = screen.getByText(
      'OpenRouter API token is required. Nothing was sent to OpenRouter.',
    );
    expect(explanation.props.accessibilityRole).toBe('alert');
    expect(screen.getByText(/deleted when it is transcribed or discarded, or automatically after 24 hours/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Tap to record' })).toBeNull();
    expect(screen.queryByText('Saved to history')).toBeNull();
    // The recording was handed to the store, not deleted.
    expect(harness.deleteTemporaryAudio).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.recordingController.getState()).toEqual({ status: 'idle' });
    expect(runTranscription).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Recovered transcript.');
    expect(runTranscription).toHaveBeenCalledTimes(2);
    expect(runTranscription.mock.calls[1][0].audio).toMatchObject({
      base64Audio: SYNTHETIC_AUDIO,
      format: 'm4a',
    });
    // Deleted on success.
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(harness.pendingRecordingStore.getState()).toEqual({ pending: null, sendingOrigin: null });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
  });

  it('deletes a kept recording on Discard without sending it again', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription().mockRejectedValue(paymentError);

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();

    expect(
      await screen.findByText(
        'OpenRouter account credits are required. OpenRouter did not process this recording.',
      ),
    ).toBeTruthy();

    fireEvent.press(screen.getByRole('button', { name: 'Discard recording' }));

    expect(await screen.findByRole('button', { name: 'Tap to record' })).toBeTruthy();
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
    expect(runTranscription).toHaveBeenCalledTimes(1);
  });

  it('tells the user when a kept recording could not be deleted and lets them discard again', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription().mockRejectedValue(paymentError);

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    await screen.findByText('Recording kept on this device');

    harness.fileSystem.failNext('deleteAll');
    fireEvent.press(screen.getByRole('button', { name: 'Discard recording' }));

    expect(await screen.findByText('Could not delete the recording. Try again.')).toBeTruthy();
    expect(screen.getByText('Recording kept on this device')).toBeTruthy();

    fireEvent.press(screen.getByRole('button', { name: 'Discard recording' }));

    await waitFor(() => {
      expect(screen.queryByText('Recording kept on this device')).toBeNull();
    });
    expect(screen.queryByText('Could not delete the recording. Try again.')).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
  });

  it('never re-sends a possibly completed request on its own, and sends once per Send again', async () => {
    const harness = createHarness();
    const retryDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription()
      .mockRejectedValueOnce(networkError)
      .mockImplementationOnce(() => retryDeferred.promise);

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();

    expect(
      await screen.findByText(
        'Network connection to OpenRouter failed. SayCopy cannot confirm whether OpenRouter processed this recording. Sending it again may be charged a second time.',
      ),
    ).toBeTruthy();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(runTranscription).toHaveBeenCalledTimes(1);

    const sendAgain = screen.getByRole('button', { name: 'Send again' });
    fireEvent.press(sendAgain);
    fireEvent.press(sendAgain);

    expect(await screen.findByLabelText('Transcribing your recording')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send again' }).props.accessibilityState).toEqual({
      disabled: true,
    });
    fireEvent.press(screen.getByRole('button', { name: 'Send again' }));
    fireEvent.press(screen.getByRole('button', { name: 'Discard recording' }));
    expect(runTranscription).toHaveBeenCalledTimes(2);
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);

    await act(async () => {
      retryDeferred.resolve(createSuccessResult('Sent once.'));
      await retryDeferred.promise;
      await flushMicrotasks();
    });

    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(screen.getByText('1 item in this session')).toBeTruthy();
    expect(runTranscription).toHaveBeenCalledTimes(2);
  });

  it('keeps the recording when a retry fails again and updates what is known', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription()
      .mockRejectedValueOnce(missingTokenError)
      .mockRejectedValueOnce(networkError);

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    fireEvent.press(await screen.findByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(screen.getByText(/Sending it again may be charged a second time/)).toBeTruthy();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(screen.queryByText('Saved to history')).toBeNull();
  });

  it('sends one request and saves one history item when Stop collides with the 3 minute cap', async () => {
    const harness = createHarness();
    const transcribeDeferred = createDeferred<{ text: string; modelId: string }>();
    const provider: TranscriptionProvider & TranslationProvider = {
      cleanupTranscript: jest.fn(async () => ({ text: 'Cleaned once.', modelId: 'chat-model' })),
      transcribeAudio: jest.fn(() => transcribeDeferred.promise),
      translateText: jest.fn(),
    };
    const createHistoryItem = jest.fn(
      async (): Promise<HistoryItem> => ({
        id: 'collision-item',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'auto',
        transcript: 'Cleaned once.',
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
        tags: [],
      }),
    );
    const recordFlowProcessors = createRecordFlowProcessors({
      historyRepository: { createHistoryItem } as unknown as HistoryRepository,
      provider,
    });

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={recordFlowProcessors}
        recordingController={harness.recordingController}
      />,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop recording' });

    // The cap fires and the user taps Stop before the screen has re-rendered.
    await act(async () => {
      harness.timer.fire();
      fireEvent.press(stopButton);
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      transcribeDeferred.resolve({ text: 'Raw once.', modelId: 'stt-model' });
      await transcribeDeferred.promise;
      await flushMicrotasks();
    });

    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(screen.getByText('1 item in this session')).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Cleaned once.');
    expect(harness.session.stop).toHaveBeenCalledTimes(1);
    expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    expect(provider.cleanupTranscript).toHaveBeenCalledTimes(1);
    expect(createHistoryItem).toHaveBeenCalledTimes(1);
    expect(harness.deleteTemporaryAudio).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
  });

  it('joins the running transcription when a Stop tap finishes after the automatic stop', async () => {
    const harness = createHarness();
    const stopGate = createDeferred<void>();
    const transcribeDeferred = createDeferred<{ text: string; modelId: string }>();
    const provider: TranscriptionProvider & TranslationProvider = {
      cleanupTranscript: jest.fn(async () => ({ text: 'Cleaned once.', modelId: 'chat-model' })),
      transcribeAudio: jest.fn(() => transcribeDeferred.promise),
      translateText: jest.fn(),
    };
    const createHistoryItem = jest.fn(
      async (): Promise<HistoryItem> => ({
        id: 'late-stop-item',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'auto',
        transcript: 'Cleaned once.',
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
        tags: [],
      }),
    );
    // The tap's stop call resolves late, after the cap's own stop has started the transcription.
    const recordingController = {
      ...harness.recordingController,
      stop: async () => {
        const audio = await harness.recordingController.stop();
        await stopGate.promise;

        return audio;
      },
    };

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createRecordFlowProcessors({
          historyRepository: { createHistoryItem } as unknown as HistoryRepository,
          provider,
        })}
        recordingController={recordingController}
      />,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      harness.timer.fire();
      fireEvent.press(stopButton);
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    });

    // Now the tap's handler continues and asks for the same recording to be processed.
    await act(async () => {
      stopGate.resolve();
      await flushMicrotasks();
    });
    await act(async () => {
      transcribeDeferred.resolve({ text: 'Raw once.', modelId: 'stt-model' });
      await transcribeDeferred.promise;
      await flushMicrotasks();
    });

    // The late tap must not cancel the run that is already paid for.
    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Cleaned once.');
    expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    expect(createHistoryItem).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
  });

  it('keeps an unsent recording when the screen closes mid-recording and offers it on return', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription().mockResolvedValue(createSuccessResult());
    const recordFlowProcessors = createProcessors(runTranscription);

    const firstVisit = render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={recordFlowProcessors}
        recordingController={harness.recordingController}
      />,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));
    await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      firstVisit.unmount();
      await flushMicrotasks();
    });

    expect(harness.session.stop).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
      origin: 'transcribe',
      reason: 'interrupted',
    });
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.deleteTemporaryAudio).not.toHaveBeenCalled();
    expect(harness.recordingController.getState()).toEqual({ status: 'idle' });
    // Leaving the tab never sends anything on the user's behalf.
    expect(runTranscription).not.toHaveBeenCalled();
    // The file is moved, not read into memory, so a large clip cannot fail to be kept.
    expect(harness.readRecordedAudio).not.toHaveBeenCalled();

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={recordFlowProcessors}
        recordingController={harness.recordingController}
      />,
    );

    expect(
      await screen.findByText('Recording stopped before it was sent. Nothing was sent to OpenRouter.'),
    ).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Transcribe recording' }));

    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(runTranscription).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
  });

  it('keeps a recording whose transcription fails after the screen has closed', async () => {
    const harness = createHarness();
    const transcriptionDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription().mockImplementation(
      () => transcriptionDeferred.promise,
    );
    const recordFlowProcessors = createProcessors(runTranscription);

    const firstVisit = render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={recordFlowProcessors}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    await screen.findByLabelText('Transcribing your recording');

    firstVisit.unmount();
    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={recordFlowProcessors}
        recordingController={harness.recordingController}
      />,
    );

    // The first send is still running, so the returning screen cannot start anything new.
    expect(await screen.findByLabelText('Transcribing your recording')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Creating result' }).props.accessibilityState).toEqual({
      disabled: true,
    });

    await act(async () => {
      transcriptionDeferred.reject(networkError);
      await flushMicrotasks();
    });

    expect(await screen.findByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(runTranscription).toHaveBeenCalledTimes(1);
  });

  it('keeps an unsent recording when the app leaves the foreground mid-recording', async () => {
    const appState = captureAppStateListener();
    const harness = createHarness();
    const runTranscription = createRunTranscription();

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));
    await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      appState.emit('inactive');
      await flushMicrotasks();
    });
    expect(harness.recordingController.getState()).toEqual({ status: 'recording' });

    await act(async () => {
      appState.emit('background');
      await flushMicrotasks();
    });

    expect(
      await screen.findByText('Recording stopped before it was sent. Nothing was sent to OpenRouter.'),
    ).toBeTruthy();
    expect(harness.session.stop).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(runTranscription).not.toHaveBeenCalled();
    expect(harness.readRecordedAudio).not.toHaveBeenCalled();
  });

  it('removes a kept recording that passed the retention limit when the tab is opened', async () => {
    const harness = createHarness();
    await harness.keepRecording({ origin: 'transcribe', reason: 'uncertain' });
    harness.advanceTime(PENDING_RECORDING_MAX_AGE_MS);

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(createRunTranscription())}
        recordingController={harness.recordingController}
      />,
    );

    expect(await screen.findByRole('button', { name: 'Tap to record' })).toBeTruthy();
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
  });

  it('keeps the recording on the device before the first request is sent', async () => {
    const harness = createHarness();
    const transcriptionDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription().mockImplementation(
      () => transcriptionDeferred.promise,
    );

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    await waitFor(() => {
      expect(runTranscription).toHaveBeenCalledTimes(1);
    });

    // If the app died here, the next launch would find the recording marked as possibly sent.
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(JSON.parse(harness.fileSystem.getRetainedMetadata() ?? '{}')).toMatchObject({
      origin: 'transcribe',
      reason: 'uncertain',
    });
    // While it is in flight there is nothing to decide, so no card is offered.
    expect(screen.queryByText('Recording kept on this device')).toBeNull();

    await act(async () => {
      transcriptionDeferred.resolve(createSuccessResult());
      await flushMicrotasks();
    });

    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
  });

  it('shows a result that finished while the tab was closed, once, when the tab returns', async () => {
    const harness = createHarness();
    const speechResultInbox = createSpeechResultInbox();
    const transcriptionDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription().mockImplementation(
      () => transcriptionDeferred.promise,
    );
    const recordFlowProcessors = createProcessors(runTranscription);
    const renderScreen = () =>
      render(
        <RecordScreen
          pendingRecordingStore={harness.pendingRecordingStore}
          recordFlowProcessors={recordFlowProcessors}
          recordingController={harness.recordingController}
          speechResultInbox={speechResultInbox}
        />,
      );

    const firstVisit = renderScreen();
    await recordAndStop();
    await screen.findByLabelText('Transcribing your recording');
    firstVisit.unmount();

    await act(async () => {
      transcriptionDeferred.resolve(createSuccessResult('Finished while away.'));
      await flushMicrotasks();
    });

    // Paid once, saved once, and nothing left to send again.
    expect(runTranscription).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState()).toEqual({ pending: null, sendingOrigin: null });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();

    const secondVisit = renderScreen();
    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Finished while away.');
    expect(screen.queryByText('Recording kept on this device')).toBeNull();

    // The result is handed over once; a later visit starts clean.
    secondVisit.unmount();
    renderScreen();
    expect(await screen.findByRole('button', { name: 'Tap to record' })).toBeTruthy();
    expect(screen.queryByTestId('result-editor')).toBeNull();
    expect(runTranscription).toHaveBeenCalledTimes(1);
  });

  it('finishes a Try again that was running when the tab closed instead of offering Send again', async () => {
    const harness = createHarness();
    const speechResultInbox = createSpeechResultInbox();
    const retryDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription()
      .mockRejectedValueOnce(paymentError)
      .mockImplementationOnce(() => retryDeferred.promise);
    const recordFlowProcessors = createProcessors(runTranscription);
    const renderScreen = () =>
      render(
        <RecordScreen
          pendingRecordingStore={harness.pendingRecordingStore}
          recordFlowProcessors={recordFlowProcessors}
          recordingController={harness.recordingController}
          speechResultInbox={speechResultInbox}
        />,
      );

    const firstVisit = renderScreen();
    await recordAndStop();
    fireEvent.press(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(runTranscription).toHaveBeenCalledTimes(2);
    });
    // The recorder is idle during a retry; only the store knows a request is running.
    expect(harness.recordingController.getState()).toEqual({ status: 'idle' });
    expect(harness.pendingRecordingStore.getState().sendingOrigin).toBe('transcribe');

    firstVisit.unmount();
    await act(async () => {
      retryDeferred.resolve(createSuccessResult('Paid retry transcript.'));
      await flushMicrotasks();
    });

    expect(harness.pendingRecordingStore.getState()).toEqual({ pending: null, sendingOrigin: null });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();

    renderScreen();
    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Paid retry transcript.');
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    expect(runTranscription).toHaveBeenCalledTimes(2);
  });

  it('keeps the recording when a Try again fails after the tab closed', async () => {
    const harness = createHarness();
    const speechResultInbox = createSpeechResultInbox();
    const retryDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription()
      .mockRejectedValueOnce(paymentError)
      .mockImplementationOnce(() => retryDeferred.promise);
    const recordFlowProcessors = createProcessors(runTranscription);
    const renderScreen = () =>
      render(
        <RecordScreen
          pendingRecordingStore={harness.pendingRecordingStore}
          recordFlowProcessors={recordFlowProcessors}
          recordingController={harness.recordingController}
          speechResultInbox={speechResultInbox}
        />,
      );

    const firstVisit = renderScreen();
    await recordAndStop();
    fireEvent.press(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(runTranscription).toHaveBeenCalledTimes(2);
    });
    firstVisit.unmount();

    await act(async () => {
      retryDeferred.reject(networkError);
      await flushMicrotasks();
    });

    renderScreen();
    expect(await screen.findByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(speechResultInbox.takeTranscription()).toBeNull();
  });

  it('shows the transcript when it could not be saved to history, without offering Send again', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription().mockResolvedValue({
      status: 'history_save_failed',
      transcript: 'Paid but unsaved transcript.',
      notice: { code: 'history_save_failed', message: HISTORY_SAVE_FAILED_MESSAGE },
    });

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();

    expect(await screen.findByText(HISTORY_SAVE_FAILED_MESSAGE)).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Paid but unsaved transcript.');
    // It is not in History, so the screen must not say it is.
    expect(screen.queryByText('Saved to history')).toBeNull();
    // The request succeeded: sending it again would only be charged again.
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(runTranscription).toHaveBeenCalledTimes(1);
  });

  it('keeps an unsaved transcript for the returning tab when the history save fails while away', async () => {
    const harness = createHarness();
    const speechResultInbox = createSpeechResultInbox();
    const transcriptionDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription().mockImplementation(
      () => transcriptionDeferred.promise,
    );
    const recordFlowProcessors = createProcessors(runTranscription);
    const renderScreen = () =>
      render(
        <RecordScreen
          pendingRecordingStore={harness.pendingRecordingStore}
          recordFlowProcessors={recordFlowProcessors}
          recordingController={harness.recordingController}
          speechResultInbox={speechResultInbox}
        />,
      );

    const firstVisit = renderScreen();
    await recordAndStop();
    await screen.findByLabelText('Transcribing your recording');
    firstVisit.unmount();
    await act(async () => {
      transcriptionDeferred.resolve({
        status: 'history_save_failed',
        transcript: 'Unsaved while away.',
        notice: { code: 'history_save_failed', message: HISTORY_SAVE_FAILED_MESSAGE },
      });
      await flushMicrotasks();
    });

    renderScreen();
    expect(await screen.findByText(HISTORY_SAVE_FAILED_MESSAGE)).toBeTruthy();
    expect(screen.getByTestId('result-editor').props.value).toBe('Unsaved while away.');
    expect(screen.queryByText('Saved to history')).toBeNull();
  });

  it('keeps the recording when an unsaved transcript has no screen or inbox to go to', async () => {
    const harness = createHarness();
    const transcriptionDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription().mockImplementation(
      () => transcriptionDeferred.promise,
    );

    const firstVisit = render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    await screen.findByLabelText('Transcribing your recording');
    firstVisit.unmount();
    await act(async () => {
      transcriptionDeferred.resolve({
        status: 'history_save_failed',
        transcript: 'Nowhere to show this.',
        notice: { code: 'history_save_failed', message: HISTORY_SAVE_FAILED_MESSAGE },
      });
      await flushMicrotasks();
    });

    expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
      origin: 'transcribe',
      reason: 'uncertain',
    });
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
  });

  it('locks Send and Discard while the kept recording is being sent', async () => {
    const harness = createHarness();
    const retryDeferred = createDeferred<TranscriptionFlowResult>();
    const runTranscription = createRunTranscription()
      .mockRejectedValueOnce(networkError)
      .mockImplementationOnce(() => retryDeferred.promise);
    const discard = jest.spyOn(harness.pendingRecordingStore, 'discard');

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    fireEvent.press(await screen.findByRole('button', { name: 'Send again' }));
    await waitFor(() => {
      expect(runTranscription).toHaveBeenCalledTimes(2);
    });

    const sendButton = screen.getByRole('button', { name: 'Send again' });
    const discardButton = screen.getByRole('button', { name: 'Discard recording' });
    expect(sendButton.props.accessibilityState).toEqual({ disabled: true });
    expect(discardButton.props.accessibilityState).toEqual({ disabled: true });
    fireEvent.press(sendButton);
    fireEvent.press(discardButton);

    // One request in flight, and the file it is uploading is still there.
    expect(runTranscription).toHaveBeenCalledTimes(2);
    expect(discard).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);

    await act(async () => {
      retryDeferred.resolve(createSuccessResult());
      await flushMicrotasks();
    });
    expect(await screen.findByText('Saved to history')).toBeTruthy();
  });

  it('sends nothing when the kept recording cannot be marked as in flight', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription().mockRejectedValueOnce(missingTokenError);

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    const tryAgain = await screen.findByRole('button', { name: 'Try again' });

    harness.fileSystem.failNext('writeMetadata');
    fireEvent.press(tryAgain);

    expect(
      await screen.findByText(
        'Could not get the recording ready to send. Nothing was sent to OpenRouter. Try again.',
      ),
    ).toBeTruthy();
    // Without the durable "may have been sent" mark, a crash would hide a paid request.
    expect(runTranscription).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(JSON.parse(harness.fileSystem.getRetainedMetadata() ?? '{}')).toMatchObject({
      reason: 'not_sent',
    });
  });

  it('sends nothing and says why when the recording cannot be stored on the device', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription().mockResolvedValue(createSuccessResult());

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    harness.fileSystem.failNext('moveAudioIntoPlace');
    await recordAndStop();

    expect(await screen.findByText(RECORDING_NOT_STORED_MESSAGE)).toBeTruthy();
    // No request without a stored, marked recording behind it.
    expect(runTranscription).not.toHaveBeenCalled();
    // It could not be kept where the 24 hour limit applies, so it is not left lying around.
    expect(harness.deleteTemporaryAudio).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(screen.queryByText('Saved to history')).toBeNull();

    // Once the device can store a recording again, recording works as usual.
    await recordAndStop();
    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(runTranscription).toHaveBeenCalledTimes(1);
  });

  it('keeps the recording unsent when it cannot be marked, and sends it on Try again', async () => {
    const harness = createHarness();
    const runTranscription = createRunTranscription().mockResolvedValue(createSuccessResult());

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    harness.fileSystem.failNext('writeMetadata', undefined, 2);
    await recordAndStop();

    expect(
      await screen.findByText(
        'Could not get the recording ready to send. Nothing was sent to OpenRouter.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Recording kept on this device')).toBeTruthy();
    expect(runTranscription).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.deleteTemporaryAudio).not.toHaveBeenCalled();

    // Still unable to write: Try again sends nothing.
    harness.fileSystem.failNext('writeMetadata');
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByText(
        'Could not get the recording ready to send. Nothing was sent to OpenRouter. Try again.',
      ),
    ).toBeTruthy();
    expect(runTranscription).not.toHaveBeenCalled();

    // Able to write again: the recording is marked, sent once, and deleted.
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Saved to history')).toBeTruthy();
    expect(runTranscription).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
  });

  it('does not report a finished recording as an error when a late Stop finds nothing to do', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const harness = createHarness();
    const stopGate = createDeferred<void>();
    const lateStopController = {
      ...harness.recordingController,
      stop: async () => {
        const audio = await harness.recordingController.stop();
        await stopGate.promise;

        return audio;
      },
    };
    const runTranscription = createRunTranscription().mockRejectedValue(missingTokenError);

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={lateStopController}
      />,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      harness.timer.fire();
      fireEvent.press(stopButton);
      await flushMicrotasks();
    });
    // The automatic stop already failed fast and kept the recording.
    expect(await screen.findByText('Recording kept on this device')).toBeTruthy();

    await act(async () => {
      stopGate.resolve();
      await flushMicrotasks();
    });

    expect(screen.queryByText('No stopped recording to process.')).toBeNull();
    expect(runTranscription).toHaveBeenCalledTimes(1);
    expect(
      capture.mock.calls.filter(([, diagnostics]) =>
        ['RecordScreen.processStoppedRecording', 'RecordScreen.handleRecordPress'].includes(
          diagnostics.operation,
        ),
      ),
    ).toEqual([]);
  });

  it('does not open the microphone when no OpenRouter token is saved', async () => {
    const harness = createHarness();
    const isProviderConfigured = jest.fn(async () => false);

    render(
      <RecordScreen
        isProviderConfigured={isProviderConfigured}
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(createRunTranscription())}
        recordingController={harness.recordingController}
      />,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));

    const alert = await screen.findByText('Add your OpenRouter token in Settings before recording.');
    expect(alert.props.accessibilityRole).toBe('alert');
    expect(isProviderConfigured).toHaveBeenCalledTimes(1);
    expect(harness.startRecording).not.toHaveBeenCalled();
    expect(harness.recordingController.getState()).toEqual({ status: 'idle' });
  });

  it('records when a token is saved, and still records if the check itself fails', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const harness = createHarness();
    const isProviderConfigured = jest
      .fn<Promise<boolean>, []>()
      .mockRejectedValueOnce(new Error('secure store unavailable: sk-or-v1-secret'));

    render(
      <RecordScreen
        isProviderConfigured={isProviderConfigured}
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(
          createRunTranscription().mockResolvedValue(createSuccessResult()),
        )}
        recordingController={harness.recordingController}
      />,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));

    expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeTruthy();
    expect(harness.startRecording).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][1]).toEqual({
      operation: 'RecordScreen.checkProviderConfigured',
      category: 'unknown',
    });
    expect(JSON.stringify(capture.mock.calls)).not.toContain('sk-or');
  });

  it('starts one recording when the record button is tapped twice during the token check', async () => {
    const harness = createHarness();
    const checkDeferred = createDeferred<boolean>();
    const isProviderConfigured = jest.fn(() => checkDeferred.promise);

    render(
      <RecordScreen
        isProviderConfigured={isProviderConfigured}
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(createRunTranscription())}
        recordingController={harness.recordingController}
      />,
    );
    const recordButton = screen.getByRole('button', { name: 'Tap to record' });
    fireEvent.press(recordButton);
    fireEvent.press(recordButton);

    await act(async () => {
      checkDeferred.resolve(true);
      await flushMicrotasks();
    });

    expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeTruthy();
    expect(isProviderConfigured).toHaveBeenCalledTimes(1);
    expect(harness.startRecording).toHaveBeenCalledTimes(1);
  });

  it('will not record over a recording that is waiting on the Translate tab', async () => {
    const harness = createHarness();
    await harness.keepRecording({ origin: 'translate', reason: 'not_sent' });

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(createRunTranscription())}
        recordingController={harness.recordingController}
      />,
    );
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Tap to record' }));

    expect(
      await screen.findByText(
        'A recording is waiting on the Translate tab. Send or discard it before recording again.',
      ),
    ).toBeTruthy();
    expect(harness.startRecording).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
  });

  it('reports every handled failure with fixed diagnostics and no user content', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const harness = createHarness();
    const privateFailure = createAppError(
      'unknown',
      'PRIVATE TRANSCRIPT sk-or-v1-secret BASE64_PRIVATE_AUDIO clipboard contents',
      {
        provider: 'openrouter',
        retryable: false,
        delivery: 'rejected',
        cause: { httpStatus: 400, payload: 'raw provider payload', audio: SYNTHETIC_AUDIO },
      },
    );
    const runTranscription = createRunTranscription()
      .mockRejectedValueOnce(privateFailure)
      .mockRejectedValueOnce(new Error(`PRIVATE TRANSLATION at ${RECORDED_URI}`));

    render(
      <RecordScreen
        pendingRecordingStore={harness.pendingRecordingStore}
        recordFlowProcessors={createProcessors(runTranscription)}
        recordingController={harness.recordingController}
      />,
    );
    await recordAndStop();
    fireEvent.press(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Send again' });

    const allowedKeys = ['operation', 'category', 'provider', 'retryable', 'delivery', 'httpStatus'];
    const reports = capture.mock.calls.map(([error, diagnostics]) => ({
      diagnostics,
      message: error.message,
    }));

    expect(reports).toEqual([
      {
        diagnostics: {
          operation: 'pendingRecordingStore.sendRecorded',
          category: 'unknown',
          provider: 'openrouter',
          retryable: false,
          delivery: 'rejected',
          httpStatus: 400,
        },
        message: 'pendingRecordingStore.sendRecorded failed (unknown).',
      },
      {
        diagnostics: { operation: 'pendingRecordingStore.sendPending', category: 'unknown' },
        message: 'pendingRecordingStore.sendPending failed (unknown).',
      },
    ]);
    for (const { diagnostics } of reports) {
      expect(Object.keys(diagnostics).every((key) => allowedKeys.includes(key))).toBe(true);
    }
    expect(JSON.stringify(reports)).not.toMatch(
      /PRIVATE|sk-or|BASE64|SYNTHETIC|clipboard|payload|file:|screen-recording/,
    );
  });
});
