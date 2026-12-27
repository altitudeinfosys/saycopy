import { reportError } from '../observability/errorReporting';
import type { TranscribeHistoryItem } from '../domain/history';
import { isAppError, type AppErrorCategory } from '../domain/errors';
import type { LanguageId } from '../domain/languages';
import type { ModelPresetId } from '../domain/modelPresets';
import type {
  FlowAudioInput,
  FlowHistoryRepository,
  TemporaryAudioCleanup,
  TranscriptionProvider,
} from './types';
import { isStaleOpenRouterOperationError } from './staleOperation';
import { cleanupTemporaryAudio } from './temporaryAudioCleanup';

export type RunTranscriptionFlowInput = {
  readonly audio: FlowAudioInput;
  readonly sourceLanguageId: LanguageId;
  readonly modelPresetId: ModelPresetId;
  readonly customModelId?: string;
  readonly transcriptionModelId?: string;
  readonly cleanupEnabled: boolean;
};

export type TranscriptionFlowDependencies = {
  readonly provider: TranscriptionProvider;
  readonly historyRepository: FlowHistoryRepository;
  readonly temporaryAudio?: TemporaryAudioCleanup;
};

export type TranscriptionFlowSuccessResult = {
  readonly status: 'success';
  readonly transcript: string;
  readonly historyItem: TranscribeHistoryItem;
};

export type TranscriptionFlowCleanupFailedResult = {
  readonly status: 'cleanup_failed';
  readonly transcript: string;
  readonly notice: {
    readonly code: 'cleanup_failed';
    readonly message: string;
    readonly provider?: string;
    readonly reason?: AppErrorCategory;
  };
  readonly historyItem: TranscribeHistoryItem;
};

/**
 * The transcript exists and was paid for, but it could not be written to local history. It is
 * handed back so it can be shown instead of being thrown away and transcribed a second time.
 */
export type TranscriptionFlowHistorySaveFailedResult = {
  readonly status: 'history_save_failed';
  readonly transcript: string;
  readonly notice: {
    readonly code: 'history_save_failed';
    readonly message: string;
  };
  readonly historyItem?: undefined;
};

export type TranscriptionFlowResult =
  | TranscriptionFlowSuccessResult
  | TranscriptionFlowCleanupFailedResult
  | TranscriptionFlowHistorySaveFailedResult;

export const HISTORY_SAVE_FAILED_MESSAGE =
  'Your transcription is ready, but it could not be saved to history. Copy it before you leave this screen.';

export const HISTORY_SAVE_AND_CLEANUP_FAILED_MESSAGE =
  'Light cleanup wasn’t completed and your original transcription could not be saved to history. Copy it before you leave this screen.';

export async function runTranscriptionFlow(
  dependencies: TranscriptionFlowDependencies,
  input: RunTranscriptionFlowInput,
): Promise<TranscriptionFlowResult> {
  try {
    const sttResult = await dependencies.provider.transcribeAudio({
      audio: input.audio,
      sourceLanguageId: input.sourceLanguageId,
      modelPresetId: input.modelPresetId,
      transcriptionModelId: input.transcriptionModelId,
    });
    let visibleText = sttResult.text;
    let cleanupFailureNotice: TranscriptionFlowCleanupFailedResult['notice'] | undefined;

    if (input.cleanupEnabled && sttResult.text.trim()) {
      try {
        visibleText = (
          await dependencies.provider.cleanupTranscript({
            text: sttResult.text,
            sourceLanguageId: input.sourceLanguageId,
            modelPresetId: input.modelPresetId,
            customModelId: input.customModelId,
          })
        ).text;
      } catch (error) {
        reportError(error, 'transcriptionFlow.cleanupTranscript');
        cleanupFailureNotice = {
          code: 'cleanup_failed',
          message:
            'Light cleanup wasn’t completed. Your original transcription was saved and is ready to use.',
          ...(isAppError(error)
            ? {
                ...(error.provider ? { provider: error.provider } : {}),
                reason: error.category,
              }
            : {}),
        };
      }
    }

    let historyItem: TranscribeHistoryItem;

    try {
      historyItem = (await dependencies.historyRepository.createHistoryItem({
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: input.sourceLanguageId,
        primaryText: visibleText,
        modelPresetId: input.modelPresetId,
        sttModelId: sttResult.modelId,
      })) as TranscribeHistoryItem;
    } catch (error) {
      // A cancelled operation is not a storage failure; let the caller drop it as before.
      if (isStaleOpenRouterOperationError(error)) {
        throw error;
      }

      reportError(error, 'transcriptionFlow.createHistoryItem');

      return {
        status: 'history_save_failed',
        transcript: visibleText,
        notice: {
          code: 'history_save_failed',
          message: cleanupFailureNotice
            ? HISTORY_SAVE_AND_CLEANUP_FAILED_MESSAGE
            : HISTORY_SAVE_FAILED_MESSAGE,
        },
      };
    }

    if (cleanupFailureNotice) {
      return {
        status: 'cleanup_failed',
        transcript: visibleText,
        notice: cleanupFailureNotice,
        historyItem,
      };
    }

    return {
      status: 'success',
      transcript: visibleText,
      historyItem,
    };
  } finally {
    await cleanupTemporaryAudio(dependencies.temporaryAudio, input.audio);
  }
}
