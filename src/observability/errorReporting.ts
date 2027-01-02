import { isAppError, isAppErrorDelivery } from '../domain/errors';

export type ErrorDiagnostics = Readonly<Record<string, string | number | boolean>>;
export type ErrorSink = (error: Error, diagnostics: ErrorDiagnostics) => void;

// Only these fixed call-site labels may enter the SDK or survive automatic event scrubbing.
const operations = new Set([
  'ActionBar.runAction',
  'HistoryDetailScreen.handleDeletePress',
  'HistoryDetailScreen.handleSavePress',
  'HistoryDetailScreen.loadHistoryItem',
  'HistoryScreen.HistoryScreen',
  'HistoryScreen.handleDeleteItem',
  'HistoryScreen.loadInitialHistoryItems',
  'RecordScreen.addResultTag',
  'RecordScreen.checkProviderConfigured',
  'RecordScreen.handleCancelRecording',
  'RecordScreen.handleRecordPress',
  'RecordScreen.handleSourceLanguageChange',
  'RecordScreen.keepActiveRecording',
  'RecordScreen.loadDefaultSettings',
  'RecordScreen.processStoppedRecording',
  'RecordScreen.sendPendingRecording',
  'RecordScreen.updateHistoryText',
  'SettingsScreen.handleOpenExternalUrl',
  'SettingsScreen.handleToggleTranscriptionModelPicker',
  'SettingsScreen.handleToggleTranslationModelPicker',
  'SettingsScreen.loadSettings',
  'SettingsScreen.runTokenOperation',
  'SettingsScreen.saveSetting',
  'TagEditor.handleAddTag',
  'TagEditor.handleRemoveTag',
  'TranslateScreen.checkProviderConfigured',
  'TranslateScreen.handleCopy',
  'TranslateScreen.handleListen',
  'TranslateScreen.handleMicPress',
  'TranslateScreen.handlePaste',
  'TranslateScreen.handleSave',
  'TranslateScreen.handleTranslate',
  'TranslateScreen.keepActiveRecording',
  'TranslateScreen.loadSavedItems',
  'TranslateScreen.loadSettings',
  'TranslateScreen.refreshSavedItems',
  'TranslateScreen.saveLanguageChoice',
  'TranslateScreen.sendPendingRecording',
  'TranslateScreen.transcribeStoppedRecording',
  'application',
  'audioRecorder.cancel',
  'audioRecorder.cleanupReference',
  'audioRecorder.interrupt',
  'audioRecorder.maxDurationStop',
  'audioRecorder.processStoppedAudio',
  'audioRecorder.restoreAudioMode',
  'audioRecorder.start',
  'audioRecorder.stopAndCleanupSession',
  'audioRecorder.stopRecording',
  'client.executeWithRetries',
  'client.parseOptionalErrorPayload',
  'fileCleanup.cleanup',
  'pendingRecordingStore.deleteCancelled',
  'pendingRecordingStore.deleteSent',
  'pendingRecordingStore.discard',
  'pendingRecordingStore.enforceRetention',
  'pendingRecordingStore.markFailed',
  'pendingRecordingStore.markInFlight',
  'pendingRecordingStore.markRemoved',
  'pendingRecordingStore.parseMetadata',
  'pendingRecordingStore.readAudio',
  'pendingRecordingStore.readAudioCleanup',
  'pendingRecordingStore.restore',
  'pendingRecordingStore.restoreCleanup',
  'pendingRecordingStore.retain',
  'pendingRecordingStore.retainCleanup',
  'pendingRecordingStore.retainMetadata',
  'pendingRecordingStore.retryDeletion',
  'pendingRecordingStore.sendPending',
  'pendingRecordingStore.sendRecorded',
  'pendingRecordingStore.sendRecordedBusy',
  'pendingRecordingStore.sendRecordedNotMarked',
  'pendingRecordingStore.sendRecordedNotStaged',
  'pendingRecordingStore.sendRecordedOccupied',
  'pendingRecordingStore.stage',
  'pendingRecordingStore.stageCleanup',
  'pendingRecordingStore.stageMetadata',
  'pendingRecordingStore.stageUnsentMetadata',
  'settings.loadAppBuildInfo',
  'settingsRepository.parseSettingValue',
  'speechPlayer.speak',
  'temporaryAudioCleanup.cleanupTemporaryAudio',
  'transcriptionFlow.cleanupTranscript',
  'transcriptionFlow.createHistoryItem',
  'translationFlow.translateText',
]);

export function isReportingOperation(value: string): boolean {
  return operations.has(value);
}

let sink: ErrorSink | undefined;
let reported = new WeakSet<object>();

export function configureErrorReporting(nextSink: ErrorSink | undefined): void {
  sink = nextSink;
  reported = new WeakSet<object>();
}

/** Report fixed diagnostics only. Never pass original errors or user content to the SDK. */
export function reportError(error: unknown, operation: string): void {
  if (!sink || isExpectedCancellation(error)) return;
  if (typeof error === 'object' && error !== null && reported.has(error)) return;

  const category = isAppError(error) ? error.category : 'unknown';
  const diagnostics: Record<string, string | number | boolean> = {
    operation: isReportingOperation(operation) ? operation : 'application',
    category,
  };
  if (isAppError(error)) {
    if (error.provider === 'openrouter') diagnostics.provider = 'openrouter';
    if (typeof error.retryable === 'boolean') diagnostics.retryable = error.retryable;
    // Fixed enum: tells a failure before the request apart from one with an unknown outcome.
    if (isAppErrorDelivery(error.delivery)) diagnostics.delivery = error.delivery;
    const cause = error.cause;
    if (typeof cause === 'object' && cause !== null && 'httpStatus' in cause &&
        typeof cause.httpStatus === 'number' && Number.isInteger(cause.httpStatus) &&
        cause.httpStatus >= 100 && cause.httpStatus <= 599) {
      diagnostics.httpStatus = cause.httpStatus;
    }
  }
  try {
    const safeError = new Error(`${diagnostics.operation} failed (${category}).`);
    sink(safeError, diagnostics);
    if (typeof error === 'object' && error !== null) reported.add(error);
  } catch {
    // Reporting must never interrupt recording/recovery or recursively report itself.
  }
}

function isExpectedCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === 'StaleOpenRouterOperationError';
}
