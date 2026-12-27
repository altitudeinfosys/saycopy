import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import {
  createRecordingRecoveryHarness,
  SYNTHETIC_AUDIO,
  type RecordingRecoveryHarness,
} from '../../audio/test/recordingRecoveryHarness';
import type { AudioRecordingController } from '../../audio/audioRecorder';
import { RECORDING_NOT_STORED_MESSAGE } from '../../audio/pendingRecordingStore';
import { createAppError } from '../../domain/errors';
import { configureErrorReporting } from '../../observability/errorReporting';
import {
  createTranslateProcessors,
  type TranslateProcessors,
} from '../../runtime/appDependencies';
import { createSpeechResultInbox, type SpeechResultInbox } from '../../runtime/speechResultInbox';
import type { SpeechPlayer } from '../../speech/speechPlayer';
import { createSettingsRepository } from '../../storage/settingsRepository';
import { createHistoryRepository } from '../../storage/sqlite/historyRepository';
import { createSqlJsLocalDatabase } from '../../storage/test/sqlJsLocalDatabase';
import TranslateScreen from '../TranslateScreen';

const rateLimitError = createAppError('rate_limited', 'OpenRouter rate limit reached.', {
  provider: 'openrouter',
  retryable: true,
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

function createProcessors(): TranslateProcessors & {
  readonly transcribe: jest.Mock;
  readonly translate: jest.Mock;
} {
  return {
    transcribe: jest.fn(async () => ({ text: 'Where is the station?', modelId: 'stt' })),
    translate: jest.fn(async () => ({ text: 'unused', modelId: 'chat' })),
  };
}

async function createScreenDependencies() {
  const database = await createSqlJsLocalDatabase();
  const settingsRepository = createSettingsRepository(database);
  await settingsRepository.saveSettings({
    translateSourceLanguageId: 'english',
    targetLanguageId: 'spanish',
  });
  const speechPlayer: SpeechPlayer = {
    speak: jest.fn(async () => 'started' as const),
    stop: jest.fn(async () => undefined),
  };

  return {
    historyRepository: createHistoryRepository(database),
    resultActions: { copyText: jest.fn(async () => undefined), shareText: jest.fn() },
    settingsRepository,
    speechPlayer,
  };
}

type ScreenDependencies = Awaited<ReturnType<typeof createScreenDependencies>>;

async function renderTranslateScreen(
  harness: RecordingRecoveryHarness,
  translateProcessors: TranslateProcessors,
  {
    dependencies,
    isProviderConfigured,
    recordingController,
    speechResultInbox,
  }: {
    readonly dependencies?: ScreenDependencies;
    readonly isProviderConfigured?: () => Promise<boolean>;
    readonly recordingController?: AudioRecordingController;
    readonly speechResultInbox?: SpeechResultInbox;
  } = {},
) {
  const screenDependencies = dependencies ?? (await createScreenDependencies());
  const view = render(
    <TranslateScreen
      {...screenDependencies}
      isProviderConfigured={isProviderConfigured}
      pendingRecordingStore={harness.pendingRecordingStore}
      recordingController={recordingController ?? harness.recordingController}
      speechResultInbox={speechResultInbox}
      translateProcessors={translateProcessors}
    />,
  );
  await screen.findByRole('button', { name: 'From language: English' });

  return { dependencies: screenDependencies, view };
}

async function speakAndStop() {
  fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
  fireEvent.press(await screen.findByRole('button', { name: 'Stop recording' }));
}

afterEach(() => {
  configureErrorReporting(undefined);
});

describe('TranslateScreen recording recovery', () => {
  it('keeps speech that could not be transcribed and adds it to the text on Try again', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    processors.transcribe.mockRejectedValueOnce(rateLimitError);
    await renderTranslateScreen(harness, processors);

    fireEvent.changeText(screen.getByLabelText('Text to translate'), 'Excuse me.');
    await speakAndStop();

    expect(
      await screen.findByText(
        'OpenRouter rate limit reached. OpenRouter did not process this recording.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Recording kept on this device')).toBeTruthy();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.deleteTemporaryAudio).not.toHaveBeenCalled();
    expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
      origin: 'translate',
      reason: 'rejected',
    });
    expect(screen.getByLabelText('Text to translate').props.value).toBe('Excuse me.');
    expect(processors.transcribe).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe(
        'Excuse me. Where is the station?',
      );
    });
    await waitFor(() => {
      expect(screen.queryByText('Recording kept on this device')).toBeNull();
    });
    expect(processors.transcribe).toHaveBeenCalledTimes(2);
    expect(processors.transcribe.mock.calls[1][0].audio).toMatchObject({
      base64Audio: SYNTHETIC_AUDIO,
    });
    // Transcribing speech never translates or saves on its own.
    expect(processors.translate).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
  });

  it('deletes kept speech on Discard and allows a new recording', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    processors.transcribe.mockRejectedValueOnce(rateLimitError);
    await renderTranslateScreen(harness, processors);
    await speakAndStop();
    await screen.findByText('Recording kept on this device');

    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    expect(
      await screen.findByText(
        'A recording is waiting on the Translate tab. Send or discard it before recording again.',
      ),
    ).toBeTruthy();
    expect(harness.startRecording).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByRole('button', { name: 'Discard recording' }));

    await waitFor(() => {
      expect(screen.queryByText('Recording kept on this device')).toBeNull();
    });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(processors.transcribe).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeTruthy();
    expect(harness.startRecording).toHaveBeenCalledTimes(2);
  });

  it('adds speech that finished while the tab was closed to the text when the tab returns', async () => {
    const harness = createRecordingRecoveryHarness();
    const speechResultInbox = createSpeechResultInbox();
    const transcribeDeferred = createDeferred<{ text: string; modelId: string }>();
    const processors = createProcessors();
    processors.transcribe.mockImplementationOnce(() => transcribeDeferred.promise);
    const { dependencies, view } = await renderTranslateScreen(harness, processors, {
      speechResultInbox,
    });
    await speakAndStop();
    await waitFor(() => {
      expect(processors.transcribe).toHaveBeenCalledTimes(1);
    });

    view.unmount();
    await act(async () => {
      transcribeDeferred.resolve({ text: 'Finished while away.', modelId: 'stt' });
      await flushMicrotasks();
    });

    // Paid once and delivered: nothing is left on the device to send a second time.
    expect(harness.pendingRecordingStore.getState()).toEqual({ pending: null, sendingOrigin: null });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();

    const secondVisit = await renderTranslateScreen(harness, processors, {
      dependencies,
      speechResultInbox,
    });
    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Finished while away.');
    });
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
    expect(processors.translate).not.toHaveBeenCalled();

    // Handed over once.
    secondVisit.view.unmount();
    await renderTranslateScreen(harness, processors, { dependencies, speechResultInbox });
    expect(screen.getByLabelText('Text to translate').props.value).toBe('');
  });

  it('finishes a Try again that was running when the tab closed', async () => {
    const harness = createRecordingRecoveryHarness();
    const speechResultInbox = createSpeechResultInbox();
    const retryDeferred = createDeferred<{ text: string; modelId: string }>();
    const processors = createProcessors();
    processors.transcribe
      .mockRejectedValueOnce(rateLimitError)
      .mockImplementationOnce(() => retryDeferred.promise);
    const { dependencies, view } = await renderTranslateScreen(harness, processors, {
      speechResultInbox,
    });
    await speakAndStop();
    fireEvent.press(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(processors.transcribe).toHaveBeenCalledTimes(2);
    });

    view.unmount();
    await act(async () => {
      retryDeferred.resolve({ text: 'Paid retry speech.', modelId: 'stt' });
      await flushMicrotasks();
    });

    expect(harness.pendingRecordingStore.getState()).toEqual({ pending: null, sendingOrigin: null });
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();

    await renderTranslateScreen(harness, processors, { dependencies, speechResultInbox });
    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Paid retry speech.');
    });
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    expect(processors.transcribe).toHaveBeenCalledTimes(2);
  });

  it('keeps the transcribed speech when Clear is tapped while it is on its way', async () => {
    const harness = createRecordingRecoveryHarness();
    const transcribeDeferred = createDeferred<{ text: string; modelId: string }>();
    const processors = createProcessors();
    processors.transcribe.mockImplementationOnce(() => transcribeDeferred.promise);
    await renderTranslateScreen(harness, processors);

    fireEvent.changeText(screen.getByLabelText('Text to translate'), 'Typed first.');
    await speakAndStop();
    await waitFor(() => {
      expect(processors.transcribe).toHaveBeenCalledTimes(1);
    });
    fireEvent.press(screen.getByRole('button', { name: 'Clear text' }));
    expect(screen.getByLabelText('Text to translate').props.value).toBe('');

    await act(async () => {
      transcribeDeferred.resolve({ text: 'Spoken after the clear.', modelId: 'stt' });
      await flushMicrotasks();
    });

    // The speech was already paid for: it arrives instead of becoming a "Send again" card.
    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe(
        'Spoken after the clear.',
      );
    });
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
  });

  it('keeps the speech on the device before the first request is sent', async () => {
    const harness = createRecordingRecoveryHarness();
    const transcribeDeferred = createDeferred<{ text: string; modelId: string }>();
    const processors = createProcessors();
    processors.transcribe.mockImplementationOnce(() => transcribeDeferred.promise);
    await renderTranslateScreen(harness, processors);
    await speakAndStop();
    await waitFor(() => {
      expect(processors.transcribe).toHaveBeenCalledTimes(1);
    });

    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(JSON.parse(harness.fileSystem.getRetainedMetadata() ?? '{}')).toMatchObject({
      origin: 'translate',
      reason: 'uncertain',
    });

    await act(async () => {
      transcribeDeferred.resolve({ text: 'Done.', modelId: 'stt' });
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    });
  });

  it('locks Speak and the kept-recording buttons while speech is being transcribed', async () => {
    const harness = createRecordingRecoveryHarness();
    const retryDeferred = createDeferred<{ text: string; modelId: string }>();
    const processors = createProcessors();
    processors.transcribe
      .mockRejectedValueOnce(rateLimitError)
      .mockImplementationOnce(() => retryDeferred.promise);
    const discard = jest.spyOn(harness.pendingRecordingStore, 'discard');
    await renderTranslateScreen(harness, processors);
    await speakAndStop();
    fireEvent.press(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(processors.transcribe).toHaveBeenCalledTimes(2);
    });

    const speakButton = screen.getByRole('button', { name: 'Transcribing' });
    expect(speakButton.props.accessibilityState).toEqual({ disabled: true });
    expect(screen.getByRole('button', { name: 'Try again' }).props.accessibilityState).toEqual({
      disabled: true,
    });
    fireEvent.press(speakButton);
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.press(screen.getByRole('button', { name: 'Discard recording' }));

    expect(harness.startRecording).toHaveBeenCalledTimes(1);
    expect(processors.transcribe).toHaveBeenCalledTimes(2);
    expect(discard).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);

    await act(async () => {
      retryDeferred.resolve({ text: 'Where is the station?', modelId: 'stt' });
      await flushMicrotasks();
    });
    expect(
      (await screen.findByRole('button', { name: 'Speak' })).props.accessibilityState,
    ).toEqual({ disabled: false });
  });

  it('sends nothing when the kept speech cannot be marked as in flight', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    processors.transcribe.mockRejectedValueOnce(rateLimitError);
    await renderTranslateScreen(harness, processors);
    await speakAndStop();
    const tryAgain = await screen.findByRole('button', { name: 'Try again' });

    harness.fileSystem.failNext('writeMetadata');
    fireEvent.press(tryAgain);

    expect(
      await screen.findByText(
        'Could not get the recording ready to send. Nothing was sent to OpenRouter. Try again.',
      ),
    ).toBeTruthy();
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(JSON.parse(harness.fileSystem.getRetainedMetadata() ?? '{}')).toMatchObject({
      reason: 'rejected',
    });
  });

  it('sends nothing and says why when the speech cannot be stored on the device', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    await renderTranslateScreen(harness, processors);

    harness.fileSystem.failNext('moveAudioIntoPlace');
    await speakAndStop();

    expect(await screen.findByText(RECORDING_NOT_STORED_MESSAGE)).toBeTruthy();
    expect(processors.transcribe).not.toHaveBeenCalled();
    expect(harness.deleteTemporaryAudio).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    expect(screen.getByLabelText('Text to translate').props.value).toBe('');

    await speakAndStop();
    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Where is the station?');
    });
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
  });

  it('keeps the speech unsent when it cannot be marked, and sends it on Try again', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    await renderTranslateScreen(harness, processors);

    harness.fileSystem.failNext('writeMetadata', undefined, 2);
    await speakAndStop();

    expect(
      await screen.findByText(
        'Could not get the recording ready to send. Nothing was sent to OpenRouter.',
      ),
    ).toBeTruthy();
    expect(processors.transcribe).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
      origin: 'translate',
      reason: 'not_sent',
    });

    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Where is the station?');
    });
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
  });

  it('transcribes a second recording that stops at the 3 minute cap with the same file name', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    await renderTranslateScreen(harness, processors);

    for (const expectedCalls of [1, 2]) {
      fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
      await screen.findByRole('button', { name: 'Stop recording' });
      await act(async () => {
        harness.timer.fire();
        await flushMicrotasks();
      });
      await waitFor(() => {
        expect(processors.transcribe).toHaveBeenCalledTimes(expectedCalls);
      });
      await screen.findByRole('button', { name: 'Speak' });
    }

    expect(screen.getByLabelText('Text to translate').props.value).toBe(
      'Where is the station? Where is the station?',
    );
    expect(harness.recordingController.getState()).toEqual({ status: 'stopped' });
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
  });

  it('does not report a finished recording as an error when a late Stop finds nothing to do', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const harness = createRecordingRecoveryHarness();
    const stopGate = createDeferred<void>();
    const lateStopController: AudioRecordingController = {
      ...harness.recordingController,
      stop: async () => {
        const audio = await harness.recordingController.stop();
        await stopGate.promise;

        return audio;
      },
    };
    const processors = createProcessors();
    processors.transcribe.mockRejectedValue(
      createAppError('unknown', 'Synthetic fast failure.', {
        provider: 'openrouter',
        retryable: false,
        delivery: 'not_sent',
      }),
    );
    await renderTranslateScreen(harness, processors, { recordingController: lateStopController });

    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop recording' });
    await act(async () => {
      harness.timer.fire();
      fireEvent.press(stopButton);
      await flushMicrotasks();
    });
    expect(await screen.findByText('Recording kept on this device')).toBeTruthy();

    await act(async () => {
      stopGate.resolve();
      await flushMicrotasks();
    });

    expect(screen.queryByText('No stopped recording to process.')).toBeNull();
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
    expect(
      capture.mock.calls.filter(
        ([, diagnostics]) => diagnostics.operation === 'TranslateScreen.transcribeStoppedRecording',
      ),
    ).toEqual([]);
  });

  it('keeps speech for Send again when it finished after the screen closed and nothing could hold the text', async () => {
    const harness = createRecordingRecoveryHarness();
    const transcribeDeferred = createDeferred<{ text: string; modelId: string }>();
    const provider = {
      cleanupTranscript: jest.fn(),
      transcribeAudio: jest.fn(() => transcribeDeferred.promise),
      translateText: jest.fn(),
    };
    const processors = createTranslateProcessors({ provider });
    const { dependencies, view } = await renderTranslateScreen(harness, processors);
    await speakAndStop();
    await waitFor(() => {
      expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    });

    view.unmount();
    // The request already left the device; the audio must outlive the closed screen.
    expect(harness.deleteTemporaryAudio).not.toHaveBeenCalled();

    await act(async () => {
      transcribeDeferred.resolve({ text: 'Text with nowhere to go.', modelId: 'stt' });
      await transcribeDeferred.promise;
      await flushMicrotasks();
    });

    expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
      origin: 'translate',
      reason: 'uncertain',
    });
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.recordingController.getState()).toEqual({ status: 'idle' });

    await renderTranslateScreen(harness, processors, { dependencies });

    expect(await screen.findByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(screen.getByText(/Sending it again may be charged a second time/)).toBeTruthy();
    // Nothing is re-sent until the user decides.
    expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
  });

  it('keeps unsent speech when the screen closes mid-recording', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    const { dependencies, view } = await renderTranslateScreen(harness, processors);
    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      view.unmount();
      await flushMicrotasks();
    });

    expect(harness.session.stop).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
      origin: 'translate',
      reason: 'interrupted',
    });
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(processors.transcribe).not.toHaveBeenCalled();
    // Moved into place without being read into memory.
    expect(harness.readRecordedAudio).not.toHaveBeenCalled();

    await renderTranslateScreen(harness, processors, { dependencies });
    fireEvent.press(await screen.findByRole('button', { name: 'Transcribe recording' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Where is the station?');
    });
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
  });

  it('discards the recording when the user cancels it', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    await renderTranslateScreen(harness, processors);
    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    await screen.findByRole('button', { name: 'Stop recording' });

    fireEvent.press(screen.getByRole('button', { name: 'Cancel recording' }));

    expect(await screen.findByRole('button', { name: 'Speak' })).toBeTruthy();
    expect(harness.deleteTemporaryAudio).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(processors.transcribe).not.toHaveBeenCalled();
  });

  it('transcribes once when Stop collides with the 3 minute cap', async () => {
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    await renderTranslateScreen(harness, processors);
    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      harness.timer.fire();
      fireEvent.press(stopButton);
      await flushMicrotasks();
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Where is the station?');
    });
    expect(harness.session.stop).toHaveBeenCalledTimes(1);
    expect(processors.transcribe).toHaveBeenCalledTimes(1);
    expect(harness.deleteTemporaryAudio).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
  });

  it('joins the running transcription when a Stop tap finishes after the automatic stop', async () => {
    const harness = createRecordingRecoveryHarness();
    const stopGate = createDeferred<void>();
    const transcribeDeferred = createDeferred<{ text: string; modelId: string }>();
    const provider = {
      cleanupTranscript: jest.fn(),
      transcribeAudio: jest.fn(() => transcribeDeferred.promise),
      translateText: jest.fn(),
    };
    const lateStopHarness: RecordingRecoveryHarness = {
      ...harness,
      recordingController: {
        ...harness.recordingController,
        stop: async () => {
          const audio = await harness.recordingController.stop();
          await stopGate.promise;

          return audio;
        },
      },
    };
    await renderTranslateScreen(lateStopHarness, createTranslateProcessors({ provider }));
    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    const stopButton = await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      harness.timer.fire();
      fireEvent.press(stopButton);
      await flushMicrotasks();
    });
    await waitFor(() => {
      expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      stopGate.resolve();
      await flushMicrotasks();
    });
    await act(async () => {
      transcribeDeferred.resolve({ text: 'Spoken once.', modelId: 'stt' });
      await transcribeDeferred.promise;
      await flushMicrotasks();
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Text to translate').props.value).toBe('Spoken once.');
    });
    expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
  });

  it('does not open the microphone when no OpenRouter token is saved', async () => {
    const harness = createRecordingRecoveryHarness();
    const isProviderConfigured = jest.fn(async () => false);
    await renderTranslateScreen(harness, createProcessors(), { isProviderConfigured });

    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));

    expect(
      await screen.findByText('Add your OpenRouter token in Settings before recording.'),
    ).toBeTruthy();
    expect(isProviderConfigured).toHaveBeenCalledTimes(1);
    expect(harness.startRecording).not.toHaveBeenCalled();
  });

  it('will not record over a recording that is waiting on the Transcribe tab', async () => {
    const harness = createRecordingRecoveryHarness();
    await harness.keepRecording({ origin: 'transcribe', reason: 'uncertain' });
    await renderTranslateScreen(harness, createProcessors());

    expect(screen.queryByText('Recording kept on this device')).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));

    expect(
      await screen.findByText(
        'A recording is waiting on the Transcribe tab. Send or discard it before recording again.',
      ),
    ).toBeTruthy();
    expect(harness.startRecording).not.toHaveBeenCalled();
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
  });

  it('reports a failed speech transcription once without any user content', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);
    const harness = createRecordingRecoveryHarness();
    const processors = createProcessors();
    processors.transcribe.mockRejectedValueOnce(
      new Error('PRIVATE SPOKEN WORDS sk-or-v1-secret BASE64_PRIVATE_AUDIO'),
    );
    await renderTranslateScreen(harness, processors);
    await speakAndStop();
    await screen.findByRole('button', { name: 'Send again' });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][1]).toEqual({
      operation: 'pendingRecordingStore.sendRecorded',
      category: 'unknown',
    });
    expect(capture.mock.calls[0][0].message).toBe(
      'pendingRecordingStore.sendRecorded failed (unknown).',
    );
    expect(JSON.stringify(capture.mock.calls)).not.toMatch(/PRIVATE|sk-or|BASE64|SYNTHETIC|file:/);
    // Exception text that the app did not write is never shown either.
    expect(screen.queryByText(/PRIVATE SPOKEN WORDS/)).toBeNull();
    expect(screen.getByText(/^Transcription did not finish\./)).toBeTruthy();
  });
});
