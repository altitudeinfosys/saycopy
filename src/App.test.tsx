import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { BackHandler } from 'react-native';

import { AppShell } from './App';
import { createPendingRecordingStore } from './audio/pendingRecordingStore';
import { createInMemoryPendingRecordingFileSystem } from './audio/test/inMemoryPendingRecordingFileSystem';
import {
  createRecordingRecoveryHarness,
  SYNTHETIC_AUDIO,
  SYNTHETIC_START_TIME,
} from './audio/test/recordingRecoveryHarness';
import {
  createRecordFlowProcessors,
  createTranslateProcessors,
  type AppDependencies,
} from './runtime/appDependencies';
import { createSpeechResultInbox } from './runtime/speechResultInbox';
import { createDemoAppDependencies } from './storage/demoAppRepositories';

function createTestAppDependencies(): AppDependencies {
  const demoDependencies = createDemoAppDependencies();
  const provider = {
    cleanupTranscript: jest.fn(),
    transcribeAudio: jest.fn(),
    translateText: jest.fn(),
  };

  return {
    ...demoDependencies,
    recordFlowProcessors: createRecordFlowProcessors({
      historyRepository: demoDependencies.historyRepository,
      provider,
    }),
    translateProcessors: createTranslateProcessors({ provider }),
    pendingRecordingStore: createPendingRecordingStore({
      fileSystem: createInMemoryPendingRecordingFileSystem(),
    }),
    speechResultInbox: createSpeechResultInbox(),
    isProviderConfigured: async () => true,
  };
}

describe('App shell', () => {
  it('shows the primary tab labels', async () => {
    render(<AppShell dependencies={createTestAppDependencies()} />);

    expect(screen.getByTestId('app-top-safe-area').props.edges).toContain('top');
    expect(screen.getByTestId('app-top-safe-area').props.edges).toContain('bottom');
    expect(screen.getByRole('tab', { name: 'Transcribe' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Translate' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'History' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Settings' })).toBeTruthy();
    expect(await screen.findByText('Tap to record')).toBeTruthy();
  });

  it('renders the record screen as the primary tab content', async () => {
    render(<AppShell dependencies={createTestAppDependencies()} />);

    expect(await screen.findByText('Tap to record')).toBeTruthy();
    expect(screen.getByText('Light cleanup on')).toBeTruthy();
  });

  it('passes shared saved settings into the Transcribe tab', async () => {
    const dependencies = createTestAppDependencies();
    await dependencies.settingsRepository.saveSettings({
      sourceLanguageId: 'english',
      modelPresetId: 'fast',
      cleanupEnabled: false,
    });

    render(<AppShell dependencies={dependencies} />);

    expect(await screen.findByText('Source: English')).toBeTruthy();
    expect(screen.getByText('Light cleanup off')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Type or paste text to translate')).toBeNull();
  });

  it('opens the Translate tab with the saved language pair', async () => {
    const dependencies = createTestAppDependencies();
    await dependencies.settingsRepository.saveSettings({
      translateSourceLanguageId: 'english',
      targetLanguageId: 'arabic',
    });

    render(<AppShell dependencies={dependencies} />);
    fireEvent.press(screen.getByRole('tab', { name: 'Translate' }));

    expect(await screen.findByRole('button', { name: 'From language: English' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'To language: Arabic' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Swap languages' })).toBeTruthy();
  });

  it('renders the history screen from the History tab', async () => {
    render(<AppShell dependencies={createTestAppDependencies()} />);

    fireEvent.press(screen.getByRole('tab', { name: 'History' }));

    expect(await screen.findByText('No saved history yet')).toBeTruthy();
    expect(screen.getByPlaceholderText('Search history')).toBeTruthy();
  });

  it('renders the settings screen from the Settings tab', async () => {
    render(<AppShell dependencies={createTestAppDependencies()} />);

    fireEvent.press(screen.getByRole('tab', { name: 'Settings' }));

    expect(await screen.findByText('OpenRouter token missing')).toBeTruthy();
    expect(screen.getByText('Recording defaults')).toBeTruthy();
    expect(await screen.findByTestId('app-version-footer')).toBeTruthy();
  });

  it('sweeps kept recordings once at launch and offers a valid one', async () => {
    const harness = createRecordingRecoveryHarness();
    harness.fileSystem.setRetained({
      audio: SYNTHETIC_AUDIO,
      metadata: JSON.stringify({
        version: 1,
        origin: 'transcribe',
        reason: 'uncertain',
        retainedAt: SYNTHETIC_START_TIME - 60_000,
      }),
    });
    const restore = jest.spyOn(harness.pendingRecordingStore, 'restore');
    const dependencies = {
      ...createTestAppDependencies(),
      pendingRecordingStore: harness.pendingRecordingStore,
    };

    render(
      <AppShell dependencies={dependencies} recordingController={harness.recordingController} />,
    );

    expect(await screen.findByText('Recording kept on this device')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard recording' })).toBeTruthy();

    fireEvent.press(screen.getByRole('tab', { name: 'History' }));
    fireEvent.press(screen.getByRole('tab', { name: 'Transcribe' }));
    expect(await screen.findByText('Recording kept on this device')).toBeTruthy();
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('keeps a recording when the tab changes mid-recording and blocks recording elsewhere', async () => {
    const harness = createRecordingRecoveryHarness();
    const dependencies = {
      ...createTestAppDependencies(),
      pendingRecordingStore: harness.pendingRecordingStore,
    };
    render(
      <AppShell dependencies={dependencies} recordingController={harness.recordingController} />,
    );

    fireEvent.press(await screen.findByRole('button', { name: 'Tap to record' }));
    await screen.findByRole('button', { name: 'Stop recording' });

    await act(async () => {
      fireEvent.press(screen.getByRole('tab', { name: 'Translate' }));
    });

    await screen.findByRole('button', { name: 'Speak' });
    await waitFor(() => {
      expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
        origin: 'transcribe',
        reason: 'interrupted',
      });
    });
    expect(harness.session.stop).toHaveBeenCalledTimes(1);
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);
    expect(harness.deleteTemporaryAudio).not.toHaveBeenCalled();

    fireEvent.press(screen.getByRole('button', { name: 'Speak' }));
    expect(
      await screen.findByText(
        'A recording is waiting on the Transcribe tab. Send or discard it before recording again.',
      ),
    ).toBeTruthy();
    expect(harness.startRecording).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByRole('tab', { name: 'Transcribe' }));

    expect(
      await screen.findByText('Recording stopped before it was sent. Nothing was sent to OpenRouter.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Transcribe recording' })).toBeTruthy();
  });

  it('returns to Transcribe from another tab when Android back is pressed', async () => {
    let hardwareBackHandler: Parameters<typeof BackHandler.addEventListener>[1] | undefined;
    const remove = jest.fn();
    const backHandlerSpy = jest
      .spyOn(BackHandler, 'addEventListener')
      .mockImplementation((_eventName, handler) => {
        hardwareBackHandler = handler;
        return { remove };
      });

    try {
      render(<AppShell dependencies={createTestAppDependencies()} />);
      fireEvent.press(screen.getByRole('tab', { name: 'Settings' }));
      expect(await screen.findByText('OpenRouter token missing')).toBeTruthy();

      act(() => {
        expect(hardwareBackHandler?.({} as never)).toBe(true);
      });

      expect(await screen.findByText('Tap to record')).toBeTruthy();
      expect(remove).toHaveBeenCalled();
    } finally {
      backHandlerSpy.mockRestore();
    }
  });
});
