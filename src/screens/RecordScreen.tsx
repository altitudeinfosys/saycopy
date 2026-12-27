import { reportError } from '../observability/errorReporting';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  type AudioRecordingController,
  type AudioRecordingState,
  MAX_RECORDING_DURATION_LABEL,
  MAX_RECORDING_DURATION_MS,
  useExpoAudioRecordingController,
} from '../audio/audioRecorder';
import type { PendingRecordingStore } from '../audio/pendingRecordingStore';
import { useAppStateTransitions } from '../audio/useAppStateTransitions';
import { usePendingRecordingState } from '../audio/usePendingRecordingState';
import LanguageSelect from '../components/LanguageSelect';
import PendingRecordingCard, {
  DISCARD_FAILED_MESSAGE,
  getPendingRecordingBlockMessage,
  MISSING_PROVIDER_KEY_MESSAGE,
  SEND_NOT_STARTED_MESSAGE,
} from '../components/PendingRecordingCard';
import RecordingPanel from '../components/RecordingPanel';
import ResultCard from '../components/ResultCard';
import { createResultActions, type ResultActions } from '../components/ActionBar';
import type { HistoryItem, Tag } from '../domain/history';
import { LANGUAGE_OPTIONS, type LanguageId } from '../domain/languages';
import { DEFAULT_TRANSCRIPTION_MODEL_ID, type ModelPresetId } from '../domain/modelPresets';
import type { TranscriptionFlowResult } from '../flows/transcriptionFlow';
import type { FlowAudioInput } from '../flows/types';
import {
  isStaleOpenRouterOperationError,
  type ProviderConfigurationCheck,
  type RecordFlowProcessors,
} from '../runtime/appDependencies';
import type { SpeechResultInbox } from '../runtime/speechResultInbox';
import { DEFAULT_APP_SETTINGS, type SettingsRepository } from '../storage/settingsRepository';
import type { HistoryRepository } from '../storage/sqlite/historyRepository';

type RecordScreenProps = {
  readonly historyRepository?: HistoryRepository;
  readonly isProviderConfigured?: ProviderConfigurationCheck;
  readonly pendingRecordingStore?: PendingRecordingStore;
  readonly recordFlowProcessors?: RecordFlowProcessors;
  readonly recordingController?: AudioRecordingController;
  readonly resultActions?: ResultActions;
  readonly settingsRepository?: SettingsRepository;
  /** Where a result goes when it arrives after this screen has closed. */
  readonly speechResultInbox?: SpeechResultInbox;
};

type RecordScreenContentProps = Omit<RecordScreenProps, 'recordingController'> & {
  readonly recordingController: AudioRecordingController;
};

type SettingsLoadStatus = 'loading' | 'ready' | 'failed';

const SETTINGS_LOAD_FAILURE_MESSAGE = 'Could not load default settings.';
const SOURCE_LANGUAGE_SAVE_FAILURE_MESSAGE = 'Could not save recording language.';

function getLanguageLabel(languageId: LanguageId) {
  return LANGUAGE_OPTIONS.find((language) => language.id === languageId)?.label ?? 'Selected language';
}

function getRecorderFailureMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }

  if (isMessageBearingObject(error)) {
    return error.message;
  }

  return 'Recording failed. Try again.';
}

function isRecordButtonBusy(state: AudioRecordingState) {
  return (
    state.status === 'requesting_permission' ||
    state.status === 'stopping' ||
    state.status === 'processing'
  );
}

function isRecordButtonActive(state: AudioRecordingState) {
  return state.status === 'recording' || state.status === 'stopping';
}

function isMessageBearingObject(value: unknown): value is { readonly message: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

export default function RecordScreen(props: RecordScreenProps = {}) {
  if (props.recordingController) {
    return <RecordScreenContent {...props} recordingController={props.recordingController} />;
  }

  return <RecordScreenWithDefaultController {...props} />;
}

function RecordScreenWithDefaultController(
  props: Omit<RecordScreenProps, 'recordingController'>,
) {
  const recordingController = useExpoAudioRecordingController();

  return <RecordScreenContent {...props} recordingController={recordingController} />;
}

function RecordScreenContent({
  historyRepository,
  isProviderConfigured,
  pendingRecordingStore,
  recordFlowProcessors,
  recordingController,
  resultActions,
  settingsRepository,
  speechResultInbox,
}: RecordScreenContentProps) {
  const [sourceLanguageId, setSourceLanguageId] = useState<LanguageId>(
    DEFAULT_APP_SETTINGS.sourceLanguageId,
  );
  const [modelPresetId, setModelPresetId] = useState<ModelPresetId>(
    DEFAULT_APP_SETTINGS.modelPresetId,
  );
  const [customModelId, setCustomModelId] = useState(DEFAULT_APP_SETTINGS.customModelId);
  const [transcriptionModelId, setTranscriptionModelId] = useState(
    DEFAULT_APP_SETTINGS.transcriptionModelId,
  );
  const [cleanupEnabled, setCleanupEnabled] = useState(DEFAULT_APP_SETTINGS.cleanupEnabled);
  const [areRecordingOptionsExpanded, setAreRecordingOptionsExpanded] = useState(false);
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [resultText, setResultText] = useState('');
  const [currentHistoryItemId, setCurrentHistoryItemId] = useState<string | null>(null);
  const [currentResultTags, setCurrentResultTags] = useState<Tag[]>([]);
  const [flowErrorText, setFlowErrorText] = useState('');
  const [savedHistoryCount, setSavedHistoryCount] = useState(0);
  const [settingsLoadStatus, setSettingsLoadStatus] = useState<SettingsLoadStatus>(
    settingsRepository ? 'loading' : 'ready',
  );
  const autoProcessedAudioUriRef = useRef<string | null>(null);
  const currentHistoryItemIdRef = useRef<string | null>(null);
  const isStartingRecordingRef = useRef(false);
  const operationGenerationRef = useRef(0);
  const stoppedAudioRunRef = useRef<Promise<void> | null>(null);
  const sourceLanguageSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const sourceLanguageSaveRequestIdRef = useRef(0);
  const isMountedRef = useRef(true);
  const [defaultResultActions] = useState(createResultActions);
  const activeRecordingController = recordingController;
  const activeResultActions = resultActions ?? defaultResultActions;
  const recordingState = useSyncExternalStore(
    activeRecordingController.subscribe,
    activeRecordingController.getState,
    activeRecordingController.getState,
  );
  const pendingRecordingState = usePendingRecordingState(pendingRecordingStore);
  const pendingRecording = pendingRecordingState.pending;
  const ownPendingRecording = pendingRecording?.origin === 'transcribe' ? pendingRecording : null;
  const isSendingRecording = pendingRecordingState.sendingOrigin !== null;
  const isSendingOwnRecording = pendingRecordingState.sendingOrigin === 'transcribe';

  const hasSavedResult = currentHistoryItemId !== null;
  const hasResult = resultText.length > 0 || hasSavedResult;
  const sourceLanguageLabel = useMemo(
    () => getLanguageLabel(sourceLanguageId),
    [sourceLanguageId],
  );
  const isAutoDetectActive = sourceLanguageId === 'auto';
  const languageOptionsTitle = 'Recording language';
  const languageOptionsSummary = `Source: ${sourceLanguageLabel}`;
  const languageOptionsToggleLabel = areRecordingOptionsExpanded
    ? 'Hide language options'
    : 'Show language options';
  const areSettingsReady = settingsLoadStatus === 'ready';
  const areSettingsLoading = settingsLoadStatus === 'loading';
  const didSettingsLoadFail = settingsLoadStatus === 'failed';
  const isRecording = isRecordButtonActive(recordingState);
  // A send keeps running after its screen closes, so the store reports it as well as the recorder.
  const isRecorderBusy = isRecordButtonBusy(recordingState) || isSendingRecording;
  const recordingBusyLabel =
    areSettingsLoading
      ? 'Loading settings'
      : didSettingsLoadFail
        ? 'Settings unavailable'
        : recordingState.status === 'requesting_permission'
          ? 'Preparing recorder'
          : recordingState.status === 'stopping'
            ? 'Stopping recording'
            : recordingState.status === 'processing' || isSendingRecording
              ? 'Creating result'
              : undefined;
  const recorderCue =
    recordingState.status === 'requesting_permission'
      ? 'Requesting microphone permission'
      : recordingState.status === 'processing'
        ? 'Creating result'
        : recordingState.status === 'failed'
          ? isStaleOpenRouterOperationError(recordingState.error)
            ? ''
            : getRecorderFailureMessage(recordingState.error)
          : '';
  const processingMessage =
    recordingState.status === 'processing' || isSendingOwnRecording
      ? 'Transcribing your recording'
      : '';
  const visibleFlowErrorText = didSettingsLoadFail
    ? SETTINGS_LOAD_FAILURE_MESSAGE
    : flowErrorText;
  const shouldUseCompactRecorder = hasResult && !isRecording && !isRecorderBusy;
  const visibleRecordingElapsedMs =
    recordingState.status === 'recording' ? recordingElapsedMs : 0;

  useEffect(() => {
    let isActive = true;

    async function loadDefaultSettings() {
      if (!settingsRepository) {
        setSettingsLoadStatus('ready');
        return;
      }

      setSettingsLoadStatus('loading');

      try {
        const loadedSettings = await settingsRepository.getSettings();
        if (!isActive) {
          return;
        }

        setSourceLanguageId(loadedSettings.sourceLanguageId);
        setModelPresetId(loadedSettings.modelPresetId);
        setCustomModelId(loadedSettings.customModelId);
        setTranscriptionModelId(loadedSettings.transcriptionModelId);
        setCleanupEnabled(loadedSettings.cleanupEnabled);
        setAreRecordingOptionsExpanded(false);
        setSettingsLoadStatus('ready');
      } catch (error) {
        reportError(error, 'RecordScreen.loadDefaultSettings');
        if (isActive) {
          setSettingsLoadStatus('failed');
          setFlowErrorText(SETTINGS_LOAD_FAILURE_MESSAGE);
        }
      }
    }

    void loadDefaultSettings();

    return () => {
      isActive = false;
    };
  }, [settingsRepository]);

  const invalidateOpenRouterOperations = useCallback(() => {
    operationGenerationRef.current += 1;
  }, []);

  const startOpenRouterOperation = useCallback(() => {
    operationGenerationRef.current += 1;

    return operationGenerationRef.current;
  }, []);

  const isOpenRouterOperationCurrent = useCallback((operationGeneration: number) => {
    return operationGenerationRef.current === operationGeneration;
  }, []);

  const setVisibleHistoryItemId = useCallback((historyItemId: string | null) => {
    currentHistoryItemIdRef.current = historyItemId;
    setCurrentHistoryItemId(historyItemId);
  }, []);

  // Both the manual stop and the 3 minute timer hand a stopped recording on. Whichever arrives
  // first owns it; the other joins that run instead of starting a second, separately billed one.
  const runStoppedAudioOnce = useCallback((run: () => Promise<void>) => {
    if (stoppedAudioRunRef.current) {
      return stoppedAudioRunRef.current;
    }

    const activeRun = run().finally(() => {
      if (stoppedAudioRunRef.current === activeRun) {
        stoppedAudioRunRef.current = null;
      }
    });
    stoppedAudioRunRef.current = activeRun;

    return activeRun;
  }, []);

  // Used when recording cannot continue (the app left the foreground or this screen closed):
  // the audio is kept on the device and nothing is sent until the user asks. The file is moved
  // as it is; it is not read into memory first.
  const keepActiveRecording = useCallback(async () => {
    if (!pendingRecordingStore) {
      return;
    }

    try {
      await activeRecordingController.interrupt(async (recording) => {
        const wasKept = await pendingRecordingStore.retain(recording, {
          origin: 'transcribe',
          reason: 'interrupted',
        });

        return wasKept ? 'retained' : undefined;
      });
    } catch (error) {
      reportError(error, 'RecordScreen.keepActiveRecording');
    }
  }, [activeRecordingController, pendingRecordingStore]);

  useEffect(() => {
    isMountedRef.current = true;
    pendingRecordingStore?.enforceRetention();

    return () => {
      isMountedRef.current = false;
      const recorderState = activeRecordingController.getState();

      // Leaving the screen is not a cancellation. A transcription that is already running
      // finishes and saves its result once, instead of being paid for and thrown away. That
      // holds for a first send (the recorder is processing) and for a retry of a kept
      // recording (the recorder is idle and only the store knows a send is running).
      if (
        recorderState.status === 'processing' ||
        pendingRecordingStore?.getState().sendingOrigin === 'transcribe'
      ) {
        return;
      }

      if (
        pendingRecordingStore &&
        (recorderState.status === 'recording' ||
          recorderState.status === 'stopping' ||
          (recorderState.status === 'stopped' && recorderState.audio))
      ) {
        void keepActiveRecording();
        return;
      }

      invalidateOpenRouterOperations();
      void activeRecordingController.cancel();
    };
  }, [
    activeRecordingController,
    invalidateOpenRouterOperations,
    keepActiveRecording,
    pendingRecordingStore,
  ]);

  useAppStateTransitions({
    onBackground: () => {
      if (activeRecordingController.getState().status === 'recording') {
        setRecordingElapsedMs(0);
        void keepActiveRecording();
      }
    },
  });

  const saveResult = useCallback(
    (nextResultText: string, historyItem?: HistoryItem) => {
      setResultText(nextResultText);
      setVisibleHistoryItemId(historyItem?.id ?? null);
      setCurrentResultTags([...(historyItem?.tags ?? [])]);
      setFlowErrorText('');
      if (historyItem) {
        setSavedHistoryCount((currentCount) => currentCount + 1);
      }
      setAreRecordingOptionsExpanded(false);
    },
    [setVisibleHistoryItemId],
  );

  const applyTranscriptionResult = useCallback(
    (result: TranscriptionFlowResult) => {
      saveResult(result.transcript, result.historyItem);

      if (result.status !== 'success') {
        // Cleanup or the history write failed; the transcript itself is shown either way.
        setFlowErrorText(result.notice.message);
      }
    },
    [saveResult],
  );

  // A result that finished while this tab was closed is shown as soon as the tab is back.
  useEffect(() => {
    if (!speechResultInbox) {
      return undefined;
    }

    const showWaitingResult = () => {
      const result = speechResultInbox.takeTranscription();
      if (result) {
        applyTranscriptionResult(result);
      }
    };

    showWaitingResult();

    return speechResultInbox.subscribe(showWaitingResult);
  }, [applyTranscriptionResult, speechResultInbox]);

  const handleAddResultTag = useCallback(
    async (tagName: string) => {
      const historyItemId = currentHistoryItemId;

      if (!historyRepository || !historyItemId) {
        throw new Error('Tags are unavailable for this result.');
      }

      let tag: Tag;
      try {
        tag = await historyRepository.assignTag(historyItemId, tagName);
      } catch (error) {
        reportError(error, 'RecordScreen.addResultTag');
        if (currentHistoryItemIdRef.current !== historyItemId) {
          return null;
        }

        throw error;
      }

      if (currentHistoryItemIdRef.current !== historyItemId) {
        return null;
      }

      const normalizedLabel = tag.label.trim().toLowerCase();
      setCurrentResultTags((currentTags) => {
        if (
          !normalizedLabel ||
          currentTags.some((currentTag) => currentTag.label.trim().toLowerCase() === normalizedLabel)
        ) {
          return currentTags;
        }

        return [...currentTags, tag];
      });

      return tag;
    },
    [currentHistoryItemId, historyRepository],
  );

  const transcribeAudio = useCallback(
    async (audio: FlowAudioInput, isCurrent: () => boolean) => {
      if (!recordFlowProcessors) {
        throw new Error('OpenRouter processing is not configured.');
      }

      const result = await recordFlowProcessors.runTranscription(
        {
          audio,
          sourceLanguageId,
          modelPresetId,
          customModelId,
          cleanupEnabled,
          ...(transcriptionModelId === DEFAULT_TRANSCRIPTION_MODEL_ID
            ? {}
            : { transcriptionModelId }),
        },
        { isCurrent },
      );

      if (!isCurrent()) {
        return;
      }

      if (isMountedRef.current) {
        applyTranscriptionResult(result);
        return;
      }

      if (speechResultInbox) {
        speechResultInbox.deliverTranscription(result);
        return;
      }

      if (!result.historyItem) {
        // Not saved, and no screen or inbox to show it on: keep the recording instead.
        throw new Error('The transcription could not be saved or shown.');
      }
    },
    [
      applyTranscriptionResult,
      cleanupEnabled,
      customModelId,
      modelPresetId,
      recordFlowProcessors,
      sourceLanguageId,
      speechResultInbox,
      transcriptionModelId,
    ],
  );

  const processStoppedRecording = useCallback(
    () =>
      runStoppedAudioOnce(async () => {
        if (!areSettingsReady) {
          if (didSettingsLoadFail) {
            setFlowErrorText(SETTINGS_LOAD_FAILURE_MESSAGE);
          }
          return;
        }

        // A Stop tap can finish after the 3 minute cap has already handled the same recording.
        // Then nothing is left to process, which is not an error.
        const stoppedState = activeRecordingController.getState();
        if (stoppedState.status !== 'stopped' || !stoppedState.audio) {
          return;
        }

        const operationGeneration = startOpenRouterOperation();
        const isCurrent = () => isOpenRouterOperationCurrent(operationGeneration);

        try {
          await activeRecordingController.processStoppedAudio(async (audio) => {
            if (!pendingRecordingStore) {
              await transcribeAudio(audio, isCurrent);
              return undefined;
            }

            const outcome = await pendingRecordingStore.sendRecorded(audio, {
              origin: 'transcribe',
              send: (recordedAudio) => transcribeAudio(recordedAudio, isCurrent),
              shouldRetain: (error) => !isStaleOpenRouterOperationError(error),
            });

            if (outcome.status === 'retained') {
              // The failure is explained on the kept-recording card, next to Try again.
              return 'retained';
            }

            if (outcome.status === 'failed') {
              throw outcome.error;
            }

            return undefined;
          });
        } catch (error) {
          reportError(error, 'RecordScreen.processStoppedRecording');
          if (isStaleOpenRouterOperationError(error) || !isCurrent()) {
            return;
          }
          // Failure details are surfaced through recorder state.
        }
      }),
    [
      activeRecordingController,
      areSettingsReady,
      didSettingsLoadFail,
      isOpenRouterOperationCurrent,
      pendingRecordingStore,
      runStoppedAudioOnce,
      startOpenRouterOperation,
      transcribeAudio,
    ],
  );

  useEffect(() => {
    if (recordingState.status === 'recording') {
      autoProcessedAudioUriRef.current = null;
    }
  }, [recordingState.status]);

  useEffect(() => {
    if (recordingState.status !== 'recording') {
      return undefined;
    }

    const intervalId = setInterval(() => {
      setRecordingElapsedMs((currentElapsedMs) =>
        Math.min(currentElapsedMs + 1000, MAX_RECORDING_DURATION_MS),
      );
    }, 1000);

    return () => {
      clearInterval(intervalId);
    };
  }, [recordingState.status]);

  useEffect(() => {
    if (
      recordingState.status !== 'stopped' ||
      recordingState.stopReason !== 'max_duration' ||
      !recordingState.audio
    ) {
      return;
    }

    const audioUri = recordingState.audio.uri ?? null;
    if (autoProcessedAudioUriRef.current === audioUri) {
      return;
    }

    autoProcessedAudioUriRef.current = audioUri;
    void processStoppedRecording();
  }, [processStoppedRecording, recordingState]);

  // Asked before the microphone opens, so a missing key never costs the user a recording.
  async function isProviderReadyForRecording() {
    if (!isProviderConfigured) {
      return true;
    }

    let isConfigured = true;
    try {
      isConfigured = await isProviderConfigured();
    } catch (error) {
      // An unreadable key store must not block recording; a failed send keeps the recording.
      reportError(error, 'RecordScreen.checkProviderConfigured');
    }

    if (!isMountedRef.current) {
      return false;
    }

    if (!isConfigured) {
      setFlowErrorText(MISSING_PROVIDER_KEY_MESSAGE);
    }

    return isConfigured;
  }

  async function handleSendPendingRecording() {
    if (!pendingRecordingStore || !areSettingsReady || isRecorderBusy) {
      return;
    }

    const operationGeneration = startOpenRouterOperation();
    const isCurrent = () => isOpenRouterOperationCurrent(operationGeneration);
    setFlowErrorText('');

    const outcome = await pendingRecordingStore.sendPending((audio) =>
      transcribeAudio(audio, isCurrent),
    );

    if (outcome.status === 'failed') {
      reportError(outcome.error, 'RecordScreen.sendPendingRecording');
    } else if (outcome.status === 'not_started' && isMountedRef.current) {
      setFlowErrorText(SEND_NOT_STARTED_MESSAGE);
    }
  }

  function handleDiscardPendingRecording() {
    if (!pendingRecordingStore || isRecorderBusy) {
      return;
    }

    setFlowErrorText(pendingRecordingStore.discard() ? '' : DISCARD_FAILED_MESSAGE);
  }

  async function handleRecordPress() {
    if (!areSettingsReady) {
      if (didSettingsLoadFail) {
        setFlowErrorText(SETTINGS_LOAD_FAILURE_MESSAGE);
      }
      return;
    }

    if (isRecorderBusy) {
      return;
    }

    if (!isRecording) {
      if (pendingRecording) {
        setFlowErrorText(getPendingRecordingBlockMessage(pendingRecording));
        return;
      }

      if (isStartingRecordingRef.current) {
        return;
      }

      isStartingRecordingRef.current = true;

      try {
        if (!(await isProviderReadyForRecording())) {
          return;
        }

        invalidateOpenRouterOperations();
        setRecordingElapsedMs(0);
        setFlowErrorText('');
        await activeRecordingController.start();
      } catch (error) {
        reportError(error, 'RecordScreen.handleRecordPress');
        // Failure details are surfaced through recorder state.
      } finally {
        isStartingRecordingRef.current = false;
      }
      return;
    }

    try {
      await activeRecordingController.stop();
      await processStoppedRecording();
    } catch (error) {
      reportError(error, 'RecordScreen.handleRecordPress');
      // Failure details are surfaced through recorder state.
    }
  }

  async function handleCancelRecording() {
    if (recordingState.status !== 'recording') {
      return;
    }

    invalidateOpenRouterOperations();
    autoProcessedAudioUriRef.current = null;
    setFlowErrorText('');

    try {
      await activeRecordingController.cancel();
      setRecordingElapsedMs(0);
    } catch (error) {
      reportError(error, 'RecordScreen.handleCancelRecording');
      // Failure details are surfaced through recorder state.
    }
  }

  const handleResultTextChange = useCallback(
    (nextText: string) => {
      setResultText(nextText);

      const historyItemId = currentHistoryItemIdRef.current;
      if (!historyRepository || !historyItemId) {
        return;
      }

      void (async () => {
        try {
          await historyRepository.updateHistoryText(historyItemId, { primaryText: nextText });
        } catch (error) {
          reportError(error, 'RecordScreen.updateHistoryText');
          if (currentHistoryItemIdRef.current === historyItemId) {
            setFlowErrorText('Could not update saved history.');
          }
        }
      })();
    },
    [historyRepository],
  );

  function handleSourceLanguageChange(languageId: LanguageId) {
    setSourceLanguageId(languageId);
    setFlowErrorText((currentErrorText) =>
      currentErrorText === SOURCE_LANGUAGE_SAVE_FAILURE_MESSAGE ? '' : currentErrorText,
    );

    if (!settingsRepository) {
      return;
    }

    sourceLanguageSaveRequestIdRef.current += 1;
    const requestId = sourceLanguageSaveRequestIdRef.current;
    sourceLanguageSaveChainRef.current = sourceLanguageSaveChainRef.current.then(async () => {
      try {
        await settingsRepository.saveSettings({ sourceLanguageId: languageId });
      } catch (error) {
        reportError(error, 'RecordScreen.handleSourceLanguageChange');
        if (isMountedRef.current && sourceLanguageSaveRequestIdRef.current === requestId) {
          setFlowErrorText(SOURCE_LANGUAGE_SAVE_FAILURE_MESSAGE);
        }
      }
    });
  }

  return (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={styles.content}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      style={styles.screen}
    >
      <View style={styles.header}>
        <View style={styles.titleGroup}>
          <Text style={styles.screenTitle}>Transcribe</Text>
          <Text style={styles.screenStatus}>Speak to capture text</Text>
        </View>
        <View style={styles.cleanupPill}>
          <Text style={styles.cleanupText}>
            {cleanupEnabled ? 'Light cleanup on' : 'Light cleanup off'}
          </Text>
        </View>
      </View>

      <View style={styles.optionsCard}>
        <Pressable
          accessibilityLabel={languageOptionsToggleLabel}
          accessibilityRole="button"
          accessibilityState={{ expanded: areRecordingOptionsExpanded }}
          onPress={() => setAreRecordingOptionsExpanded((isExpanded) => !isExpanded)}
          style={styles.optionsToggle}
        >
          <View style={styles.optionsToggleText}>
            <Text style={styles.optionsTitle}>{languageOptionsTitle}</Text>
            <Text style={styles.optionsSummary}>{languageOptionsSummary}</Text>
          </View>
          <Text style={styles.optionsAction}>
            {areRecordingOptionsExpanded ? 'Hide' : 'Show'}
          </Text>
        </Pressable>

        {areRecordingOptionsExpanded ? (
          <View style={styles.optionsBody}>
            <LanguageSelect
              includeAuto
              label="Source language"
              onChange={handleSourceLanguageChange}
              value={sourceLanguageId}
            />
            {isAutoDetectActive ? (
              <Text style={styles.autoDetectNote}>
                Auto-detect uses Whisper Large V3 Turbo to preserve the detected language. Select a
                language to use {transcriptionModelId} instead.
              </Text>
            ) : null}

          </View>
        ) : null}
      </View>

      {ownPendingRecording ? (
        <PendingRecordingCard
          isSending={isRecorderBusy || !areSettingsReady}
          onDiscard={handleDiscardPendingRecording}
          onSend={() => void handleSendPendingRecording()}
          pending={ownPendingRecording}
        />
      ) : shouldUseCompactRecorder ? (
        <View style={styles.compactRecorder}>
          <View style={styles.compactRecorderText}>
            <Text style={styles.compactRecorderTitle}>Ready for another recording</Text>
            <Text style={styles.compactRecorderMeta}>{MAX_RECORDING_DURATION_LABEL}</Text>
          </View>
          <Pressable
            accessibilityLabel="Tap to record"
            accessibilityRole="button"
            accessibilityState={{ disabled: !areSettingsReady }}
            disabled={!areSettingsReady}
            onPress={() => void handleRecordPress()}
            style={[styles.compactRecordButton, !areSettingsReady && styles.compactRecordButtonDisabled]}
          >
            <Text style={styles.compactRecordButtonText}>Record again</Text>
            <Text style={styles.compactRecordButtonSubtext}>Tap to record</Text>
          </Pressable>
        </View>
      ) : (
        <RecordingPanel
          busyLabel={recordingBusyLabel}
          elapsedMs={visibleRecordingElapsedMs}
          isDisabled={isRecorderBusy || !areSettingsReady}
          isRecording={isRecording}
          onCancelPress={() => void handleCancelRecording()}
          onRecordPress={handleRecordPress}
        />
      )}

      {areSettingsLoading ? (
        <Text accessibilityLiveRegion="polite" style={styles.settingsLoadText}>
          Loading default settings
        </Text>
      ) : null}

      {processingMessage ? (
        <View
          accessibilityLiveRegion="polite"
          accessibilityRole="progressbar"
          accessibilityLabel={processingMessage}
          style={styles.processingStatus}
          testID="processing-status"
        >
          <ActivityIndicator color="#2563EB" size="small" />
          <Text style={styles.processingStatusText}>{processingMessage}</Text>
        </View>
      ) : null}

      {recorderCue ? (
        <Text
          accessibilityLiveRegion={recordingState.status === 'failed' ? 'assertive' : 'polite'}
          accessibilityRole={recordingState.status === 'failed' ? 'alert' : 'text'}
          style={[
            styles.recorderCue,
            recordingState.status === 'failed' ? styles.recorderCueError : null,
          ]}
        >
          {recorderCue}
        </Text>
      ) : null}

      {visibleFlowErrorText ? (
        <Text
          accessibilityLiveRegion="assertive"
          accessibilityRole="alert"
          style={styles.flowErrorText}
        >
          {visibleFlowErrorText}
        </Text>
      ) : null}

      {savedHistoryCount > 0 ? (
        <View style={styles.savedRow}>
          <Text accessibilityLiveRegion="polite" style={styles.savedLabel}>
            Saved to history
          </Text>
          <Text style={styles.savedMeta}>
            {savedHistoryCount} {savedHistoryCount === 1 ? 'item' : 'items'} in this session
          </Text>
        </View>
      ) : null}

      {hasResult ? (
        <ResultCard
          actions={activeResultActions}
          canAddTag={Boolean(historyRepository && currentHistoryItemId)}
          key={currentHistoryItemId ?? 'unsaved-result'}
          mode="transcribe"
          onAddTag={handleAddResultTag}
          onChangeText={handleResultTextChange}
          tags={currentResultTags}
          value={resultText}
        />
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    backgroundColor: '#F8FAFC',
    flex: 1,
  },
  content: {
    gap: 18,
    padding: 20,
    paddingBottom: 32,
  },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'space-between',
  },
  titleGroup: {
    flexShrink: 1,
  },
  screenTitle: {
    color: '#111827',
    fontSize: 32,
    fontWeight: '800',
  },
  screenStatus: {
    color: '#64748B',
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '700',
    marginTop: 2,
  },
  cleanupPill: {
    backgroundColor: '#ECFDF5',
    borderColor: '#A7F3D0',
    borderRadius: 999,
    borderWidth: 1,
    flexShrink: 1,
    maxWidth: '100%',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  cleanupText: {
    color: '#047857',
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '800',
    textAlign: 'center',
  },
  optionsCard: {
    backgroundColor: '#FFFFFF',
    borderColor: '#E2E8F0',
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
  },
  optionsToggle: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
    justifyContent: 'space-between',
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  optionsToggleText: {
    flex: 1,
    gap: 2,
  },
  optionsTitle: {
    color: '#111827',
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '800',
  },
  optionsSummary: {
    color: '#64748B',
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '700',
  },
  optionsAction: {
    color: '#2563EB',
    flexShrink: 0,
    fontSize: 13,
    fontWeight: '800',
  },
  optionsBody: {
    borderColor: '#E2E8F0',
    borderTopWidth: 1,
    gap: 16,
    padding: 14,
  },
  autoDetectNote: {
    backgroundColor: '#EFF6FF',
    borderColor: '#BFDBFE',
    borderRadius: 8,
    borderWidth: 1,
    color: '#1E40AF',
    fontSize: 12,
    fontWeight: '700',
    lineHeight: 17,
    padding: 10,
  },
  compactRecorder: {
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderColor: '#BBF7D0',
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'space-between',
    padding: 14,
  },
  compactRecorderText: {
    flex: 1,
    gap: 3,
    minWidth: 170,
  },
  compactRecorderTitle: {
    color: '#111827',
    flexShrink: 1,
    fontSize: 15,
    fontWeight: '800',
  },
  compactRecorderMeta: {
    color: '#64748B',
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '700',
  },
  compactRecordButton: {
    alignItems: 'center',
    backgroundColor: '#111827',
    borderRadius: 10,
    minHeight: 46,
    minWidth: 128,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  compactRecordButtonDisabled: {
    backgroundColor: '#64748B',
  },
  compactRecordButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
  },
  compactRecordButtonSubtext: {
    color: '#CBD5E1',
    fontSize: 11,
    fontWeight: '700',
    marginTop: 2,
  },
  processingStatus: {
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderColor: '#BFDBFE',
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  processingStatusText: {
    color: '#1D4ED8',
    flex: 1,
    fontSize: 14,
    fontWeight: '800',
  },
  savedRow: {
    alignItems: 'center',
    backgroundColor: '#F0FDF4',
    borderColor: '#BBF7D0',
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    justifyContent: 'space-between',
    padding: 12,
  },
  savedLabel: {
    color: '#166534',
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '800',
  },
  savedMeta: {
    color: '#15803D',
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '700',
  },
  recorderCue: {
    color: '#64748B',
    fontSize: 13,
    fontWeight: '700',
    marginTop: -8,
  },
  recorderCueError: {
    color: '#B91C1C',
  },
  flowErrorText: {
    color: '#B91C1C',
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '700',
    marginTop: -8,
  },
  settingsLoadText: {
    color: '#64748B',
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '700',
    marginTop: -8,
  },
});
