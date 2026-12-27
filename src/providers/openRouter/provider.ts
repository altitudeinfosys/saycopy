import { getEffectiveChatModelId } from '../../domain/modelPresets';
import { createAppError } from '../../domain/errors';
import { resolveTranscriptionModelId } from '../../domain/transcriptionModelLanguages';
import type {
  FlowCleanupTranscriptInput,
  FlowTextResult,
  FlowTranscribeAudioInput,
  FlowTranslateTextInput,
  TranscriptionProvider,
  TranslationProvider,
} from '../../flows/types';
import type { OpenRouterClient } from './client';
import {
  buildCleanupChatRequest,
  buildTranscriptionRequest,
  buildTranslationChatRequest,
} from './requests';

export type OpenRouterProvider = TranscriptionProvider & TranslationProvider;

export type OpenRouterProviderOptions = {
  readonly client: OpenRouterClient;
};

export function createOpenRouterProvider({
  client,
}: OpenRouterProviderOptions): OpenRouterProvider {
  async function transcribeAudio(input: FlowTranscribeAudioInput): Promise<FlowTextResult> {
    const modelId = resolveTranscriptionModelId(
      input.transcriptionModelId,
      input.sourceLanguageId,
    );
    if (modelId === 'microsoft/mai-transcribe-1.5' && input.audio.format === 'm4a') {
      throw createAppError('unknown',
        'MAI-Transcribe 1.5 cannot accept SayCopy’s M4A recordings. Choose Whisper Large V3 Turbo in Settings or select Auto-detect.',
        { provider: 'openrouter', retryable: false, delivery: 'not_sent' });
    }
    const result = await client.requestTranscription(
      buildTranscriptionRequest({
        base64Audio: input.audio.base64Audio,
        format: input.audio.format,
        languageId: input.sourceLanguageId,
        modelId,
      }),
    );

    return {
      text: result.text,
      modelId,
    };
  }

  async function cleanupTranscript(input: FlowCleanupTranscriptInput): Promise<FlowTextResult> {
    const modelId = getEffectiveChatModelId(input);
    const result = await client.requestChatCompletion(
      buildCleanupChatRequest({
        text: input.text,
        modelId,
      }),
    );

    if (result.finishReason !== 'stop') {
      throw createAppError(
        'malformed_response',
        'OpenRouter did not finish Light cleanup normally.',
        {
          provider: 'openrouter',
          retryable: false,
          cause: { finishReason: result.finishReason ?? 'missing' },
        },
      );
    }

    if (!result.content.trim()) {
      throw createAppError('malformed_response', 'OpenRouter returned an empty cleanup result.', {
        provider: 'openrouter',
        retryable: true,
      });
    }

    return {
      text: result.content,
      modelId,
    };
  }

  async function translateText(input: FlowTranslateTextInput): Promise<FlowTextResult> {
    const modelId = getEffectiveChatModelId(input);
    const result = await client.requestChatCompletion(
      buildTranslationChatRequest({
        text: input.text,
        sourceLanguageId: input.sourceLanguageId,
        targetLanguageId: input.targetLanguageId,
        modelId,
      }),
    );

    if (result.finishReason === 'length') {
      throw createAppError('malformed_response', 'OpenRouter cut the translation short.', {
        provider: 'openrouter',
        retryable: false,
        cause: { finishReason: result.finishReason },
      });
    }

    if (!result.content.trim()) {
      throw createAppError('malformed_response', 'OpenRouter returned an empty translation.', {
        provider: 'openrouter',
        retryable: true,
      });
    }

    return {
      text: result.content,
      modelId,
    };
  }

  return {
    cleanupTranscript,
    transcribeAudio,
    translateText,
  };
}
