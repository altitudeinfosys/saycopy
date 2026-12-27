import { act, renderHook } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';

import { PENDING_RECORDING_MAX_AGE_MS } from '../pendingRecordingStore';
import {
  createRecordingRecoveryHarness,
  SYNTHETIC_AUDIO,
  SYNTHETIC_START_TIME,
} from '../test/recordingRecoveryHarness';
import { usePendingRecordingRetention } from '../usePendingRecordingRetention';

let restoreAppState: (() => void) | undefined;

/** Assigned directly: restoring a spy on the shared jest AppState mock would strip the mock. */
function captureAppStateListeners() {
  const original = AppState.addEventListener;
  const listeners = new Set<(state: AppStateStatus) => void>();

  AppState.addEventListener = ((_type: string, handler: (state: AppStateStatus) => void) => {
    listeners.add(handler);

    return { remove: () => listeners.delete(handler) };
  }) as unknown as typeof AppState.addEventListener;
  restoreAppState = () => {
    AppState.addEventListener = original;
  };

  return {
    count: () => listeners.size,
    emit(state: AppStateStatus) {
      [...listeners].forEach((listener) => listener(state));
    },
  };
}

async function flushMicrotasks(count = 20): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  restoreAppState?.();
  restoreAppState = undefined;
  jest.useRealTimers();
});

describe('usePendingRecordingRetention', () => {
  it('restores a kept recording once at launch', () => {
    const harness = createRecordingRecoveryHarness();
    harness.fileSystem.setRetained({
      audio: SYNTHETIC_AUDIO,
      metadata: JSON.stringify({
        version: 1,
        origin: 'translate',
        reason: 'not_sent',
        retainedAt: SYNTHETIC_START_TIME - 60_000,
      }),
    });
    const restore = jest.spyOn(harness.pendingRecordingStore, 'restore');

    const view = renderHook(() => usePendingRecordingRetention(harness.pendingRecordingStore));
    view.rerender({});

    expect(restore).toHaveBeenCalledTimes(1);
    expect(harness.pendingRecordingStore.getState().pending).toMatchObject({
      origin: 'translate',
      reason: 'not_sent',
    });
  });

  it('deletes an expired recording at launch', () => {
    const harness = createRecordingRecoveryHarness();
    harness.fileSystem.setRetained({
      audio: SYNTHETIC_AUDIO,
      metadata: JSON.stringify({
        version: 1,
        origin: 'transcribe',
        reason: 'uncertain',
        retainedAt: SYNTHETIC_START_TIME - PENDING_RECORDING_MAX_AGE_MS,
      }),
    });

    renderHook(() => usePendingRecordingRetention(harness.pendingRecordingStore));

    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
  });

  it('deletes an expired recording when the app returns to the foreground', async () => {
    const appState = captureAppStateListeners();
    const harness = createRecordingRecoveryHarness();
    await harness.keepRecording({ origin: 'transcribe', reason: 'uncertain' });
    renderHook(() => usePendingRecordingRetention(harness.pendingRecordingStore));
    expect(appState.count()).toBe(1);

    harness.advanceTime(PENDING_RECORDING_MAX_AGE_MS - 1);
    act(() => appState.emit('active'));
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);

    harness.advanceTime(1);
    act(() => appState.emit('active'));

    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
  });

  it('deletes the recording at its limit while the app stays open', async () => {
    jest.useFakeTimers();
    const harness = createRecordingRecoveryHarness();
    await harness.keepRecording({ origin: 'transcribe', reason: 'rejected' });
    harness.advanceTime(60_000);
    renderHook(() => usePendingRecordingRetention(harness.pendingRecordingStore));

    const remainingMs = PENDING_RECORDING_MAX_AGE_MS - 60_000;
    harness.advanceTime(remainingMs - 1);
    act(() => {
      jest.advanceTimersByTime(remainingMs - 1);
    });
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);

    harness.advanceTime(1);
    act(() => {
      jest.advanceTimersByTime(1);
    });

    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
    expect(harness.fileSystem.getRetainedMetadata()).toBeNull();
  });

  it('does not delete a recording while it is being sent, and sweeps once the send ends', async () => {
    jest.useFakeTimers();
    const harness = createRecordingRecoveryHarness();
    await harness.keepRecording({ origin: 'transcribe', reason: 'not_sent' });
    renderHook(() => usePendingRecordingRetention(harness.pendingRecordingStore));

    let failSend!: (error: Error) => void;
    let sending!: Promise<unknown>;
    await act(async () => {
      sending = harness.pendingRecordingStore.sendPending(
        () =>
          new Promise<void>((_resolve, reject) => {
            failSend = reject;
          }),
      );
      await flushMicrotasks();
    });

    harness.advanceTime(PENDING_RECORDING_MAX_AGE_MS + 1);
    act(() => {
      jest.advanceTimersByTime(PENDING_RECORDING_MAX_AGE_MS + 1);
    });
    // The upload still needs the file.
    expect(harness.fileSystem.getRetainedAudio()).toBe(SYNTHETIC_AUDIO);

    await act(async () => {
      failSend(new Error('synthetic network failure'));
      await sending;
      await flushMicrotasks();
    });
    act(() => {
      jest.advanceTimersByTime(1);
    });

    expect(harness.pendingRecordingStore.getState().pending).toBeNull();
    expect(harness.fileSystem.getRetainedAudio()).toBeNull();
  });

  it('cancels its timer when the recording is discarded', async () => {
    jest.useFakeTimers();
    const harness = createRecordingRecoveryHarness();
    await harness.keepRecording({ origin: 'transcribe', reason: 'not_sent' });
    const enforceRetention = jest.spyOn(harness.pendingRecordingStore, 'enforceRetention');
    renderHook(() => usePendingRecordingRetention(harness.pendingRecordingStore));
    const callsAfterLaunch = enforceRetention.mock.calls.length;

    act(() => {
      harness.pendingRecordingStore.discard();
    });
    act(() => {
      jest.advanceTimersByTime(PENDING_RECORDING_MAX_AGE_MS * 2);
    });

    expect(enforceRetention).toHaveBeenCalledTimes(callsAfterLaunch);
  });
});
