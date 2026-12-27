import {
  HISTORY_SAVE_AND_CLEANUP_FAILED_MESSAGE,
  HISTORY_SAVE_FAILED_MESSAGE,
  runTranscriptionFlow,
} from '../transcriptionFlow';
import { StaleOpenRouterOperationError } from '../staleOperation';
import { createAppError } from '../../domain/errors';
import { configureErrorReporting } from '../../observability/errorReporting';

describe('runTranscriptionFlow', () => {
  it('transcribes audio, cleans the transcript, auto-saves visible text, and cleans up temporary audio', async () => {
    const provider = {
      transcribeAudio: jest.fn().mockResolvedValue({
        text: 'hello world from raw audio',
        modelId: 'openai/whisper-large-v3',
      }),
      cleanupTranscript: jest.fn().mockResolvedValue({
        text: 'Hello world from raw audio.',
        modelId: 'openai/gpt-4.1-mini',
      }),
    };
    const historyRepository = {
      createHistoryItem: jest.fn().mockResolvedValue({
        id: 'history-1',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'english',
        transcript: 'Hello world from raw audio.',
        createdAt: '2026-07-05T12:00:00.000Z',
      }),
    };
    const temporaryAudio = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };

    const result = await runTranscriptionFlow(
      { provider, historyRepository, temporaryAudio },
      {
        audio: {
          uri: 'file:///tmp/recording.m4a',
          base64Audio: 'base64-audio',
          format: 'm4a',
        },
        sourceLanguageId: 'english',
        modelPresetId: 'balanced',
        cleanupEnabled: true,
      },
    );

    expect(provider.transcribeAudio).toHaveBeenCalledWith({
      audio: {
        uri: 'file:///tmp/recording.m4a',
        base64Audio: 'base64-audio',
        format: 'm4a',
      },
      sourceLanguageId: 'english',
      modelPresetId: 'balanced',
    });
    expect(provider.cleanupTranscript).toHaveBeenCalledWith({
      text: 'hello world from raw audio',
      sourceLanguageId: 'english',
      modelPresetId: 'balanced',
    });
    expect(historyRepository.createHistoryItem).toHaveBeenCalledWith({
      mode: 'transcribe',
      sourceType: 'voice',
      sourceLanguageId: 'english',
      primaryText: 'Hello world from raw audio.',
      modelPresetId: 'balanced',
      sttModelId: 'openai/whisper-large-v3',
    });
    expect(temporaryAudio.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/recording.m4a',
    });
    expect(result).toEqual({
      status: 'success',
      transcript: 'Hello world from raw audio.',
      historyItem: {
        id: 'history-1',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'english',
        transcript: 'Hello world from raw audio.',
        createdAt: '2026-07-05T12:00:00.000Z',
      },
    });
  });

  it('falls back to raw visible text, saves it, and cleans up audio when cleanup fails', async () => {
    const provider = {
      transcribeAudio: jest.fn().mockResolvedValue({
        text: 'raw transcript without cleanup',
        modelId: 'openai/whisper-large-v3',
      }),
      cleanupTranscript: jest.fn().mockRejectedValue(
        createAppError('provider_unavailable', 'OpenRouter is temporarily unavailable.', {
          provider: 'openrouter',
          retryable: true,
        }),
      ),
    };
    const historyRepository = {
      createHistoryItem: jest.fn().mockResolvedValue({
        id: 'history-raw',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'auto',
        transcript: 'raw transcript without cleanup',
        createdAt: '2026-07-05T12:05:00.000Z',
      }),
    };
    const temporaryAudio = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };

    const result = await runTranscriptionFlow(
      { provider, historyRepository, temporaryAudio },
      {
        audio: {
          uri: 'file:///tmp/raw-recording.m4a',
          base64Audio: 'raw-base64-audio',
          format: 'm4a',
        },
        sourceLanguageId: 'auto',
        modelPresetId: 'fast',
        cleanupEnabled: true,
      },
    );

    expect(historyRepository.createHistoryItem).toHaveBeenCalledWith({
      mode: 'transcribe',
      sourceType: 'voice',
      sourceLanguageId: 'auto',
      primaryText: 'raw transcript without cleanup',
      modelPresetId: 'fast',
      sttModelId: 'openai/whisper-large-v3',
    });
    expect(temporaryAudio.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/raw-recording.m4a',
    });
    expect(result).toEqual({
      status: 'cleanup_failed',
      transcript: 'raw transcript without cleanup',
      notice: {
        code: 'cleanup_failed',
        message:
          'Light cleanup wasn’t completed. Your original transcription was saved and is ready to use.',
        provider: 'openrouter',
        reason: 'provider_unavailable',
      },
      historyItem: {
        id: 'history-raw',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'auto',
        transcript: 'raw transcript without cleanup',
        createdAt: '2026-07-05T12:05:00.000Z',
      },
    });
  });

  it('does not turn a cleanup payment rejection into a transcription credit error', async () => {
    const provider = {
      transcribeAudio: jest.fn().mockResolvedValue({
        text: 'the original transcription is still useful',
        modelId: 'openai/whisper-large-v3',
      }),
      cleanupTranscript: jest.fn().mockRejectedValue(
        createAppError('payment_required', 'OpenRouter account credits are required.', {
          provider: 'openrouter',
          retryable: false,
        }),
      ),
    };
    const historyRepository = {
      createHistoryItem: jest.fn().mockResolvedValue({
        id: 'history-payment-fallback',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'english',
        transcript: 'the original transcription is still useful',
        createdAt: '2026-07-30T12:05:00.000Z',
      }),
    };

    const result = await runTranscriptionFlow(
      { provider, historyRepository },
      {
        audio: {
          uri: 'file:///tmp/payment-fallback.m4a',
          base64Audio: 'payment-fallback-base64',
          format: 'm4a',
        },
        sourceLanguageId: 'english',
        modelPresetId: 'best_quality',
        cleanupEnabled: true,
      },
    );

    expect(result).toMatchObject({
      status: 'cleanup_failed',
      transcript: 'the original transcription is still useful',
      notice: {
        code: 'cleanup_failed',
        provider: 'openrouter',
        reason: 'payment_required',
      },
    });
    expect(result.status === 'cleanup_failed' ? result.notice.message : '').not.toMatch(
      /credit|required/i,
    );
    expect(historyRepository.createHistoryItem).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryText: 'the original transcription is still useful',
      }),
    );
  });

  it('skips cleanup for a blank raw transcription', async () => {
    const provider = {
      transcribeAudio: jest.fn().mockResolvedValue({
        text: '   ',
        modelId: 'openai/whisper-large-v3',
      }),
      cleanupTranscript: jest.fn(),
    };
    const historyRepository = {
      createHistoryItem: jest.fn().mockResolvedValue({
        id: 'history-blank',
        mode: 'transcribe',
        sourceType: 'voice',
        sourceLanguageId: 'english',
        transcript: '   ',
        createdAt: '2026-07-30T12:06:00.000Z',
      }),
    };

    const result = await runTranscriptionFlow(
      { provider, historyRepository },
      {
        audio: {
          uri: 'file:///tmp/blank-recording.m4a',
          base64Audio: 'blank-recording-base64',
          format: 'm4a',
        },
        sourceLanguageId: 'english',
        modelPresetId: 'balanced',
        cleanupEnabled: true,
      },
    );

    expect(provider.cleanupTranscript).not.toHaveBeenCalled();
    expect(historyRepository.createHistoryItem).toHaveBeenCalledWith(
      expect.objectContaining({ primaryText: '   ' }),
    );
    expect(result).toMatchObject({
      status: 'success',
      transcript: '   ',
    });
  });

  it('hands back the paid transcript when it cannot be saved to history', async () => {
    const capture = jest.fn();
    configureErrorReporting(capture);

    try {
      const provider = {
        transcribeAudio: jest.fn().mockResolvedValue({ text: 'raw paid words', modelId: 'stt' }),
        cleanupTranscript: jest.fn().mockResolvedValue({ text: 'Paid words.', modelId: 'chat' }),
      };
      const historyRepository = {
        createHistoryItem: jest
          .fn()
          .mockRejectedValue(new Error('SQLITE_FULL while saving "Paid words."')),
      };

      await expect(
        runTranscriptionFlow(
          { provider, historyRepository },
          {
            audio: { base64Audio: 'synthetic-audio', format: 'm4a' },
            sourceLanguageId: 'english',
            modelPresetId: 'balanced',
            cleanupEnabled: true,
          },
        ),
      ).resolves.toEqual({
        status: 'history_save_failed',
        transcript: 'Paid words.',
        notice: {
          code: 'history_save_failed',
          message: HISTORY_SAVE_FAILED_MESSAGE,
        },
      });

      // One paid request, and the storage failure is reported without the transcript.
      expect(provider.transcribeAudio).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0][1]).toEqual({
        operation: 'transcriptionFlow.createHistoryItem',
        category: 'unknown',
      });
      expect(JSON.stringify(capture.mock.calls)).not.toMatch(/Paid words|SQLITE/);
    } finally {
      configureErrorReporting(undefined);
    }
  });

  it('says so when both cleanup and the history save failed', async () => {
    const provider = {
      transcribeAudio: jest.fn().mockResolvedValue({ text: 'raw paid words', modelId: 'stt' }),
      cleanupTranscript: jest.fn().mockRejectedValue(new Error('cleanup unavailable')),
    };
    const historyRepository = {
      createHistoryItem: jest.fn().mockRejectedValue(new Error('disk full')),
    };

    await expect(
      runTranscriptionFlow(
        { provider, historyRepository },
        {
          audio: { base64Audio: 'synthetic-audio', format: 'm4a' },
          sourceLanguageId: 'english',
          modelPresetId: 'balanced',
          cleanupEnabled: true,
        },
      ),
    ).resolves.toMatchObject({
      status: 'history_save_failed',
      transcript: 'raw paid words',
      notice: { message: HISTORY_SAVE_AND_CLEANUP_FAILED_MESSAGE },
    });
  });

  it('still treats a cancelled operation as a cancellation, not a storage failure', async () => {
    const provider = {
      transcribeAudio: jest.fn().mockResolvedValue({ text: 'cancelled words', modelId: 'stt' }),
      cleanupTranscript: jest.fn(),
    };
    const cancellation = new StaleOpenRouterOperationError();
    const historyRepository = {
      createHistoryItem: jest.fn().mockRejectedValue(cancellation),
    };

    await expect(
      runTranscriptionFlow(
        { provider, historyRepository },
        {
          audio: { base64Audio: 'synthetic-audio', format: 'm4a' },
          sourceLanguageId: 'english',
          modelPresetId: 'balanced',
          cleanupEnabled: false,
        },
      ),
    ).rejects.toBe(cancellation);
  });

  it('propagates sanitized provider errors without saving raw error payloads', async () => {
    const sanitizedError = createAppError('missing_token', 'OpenRouter API token is required.', {
      provider: 'openrouter',
      retryable: false,
    });
    const provider = {
      transcribeAudio: jest.fn().mockRejectedValue(sanitizedError),
      cleanupTranscript: jest.fn(),
    };
    const historyRepository = {
      createHistoryItem: jest.fn(),
    };
    const temporaryAudio = {
      cleanup: jest.fn().mockResolvedValue(undefined),
    };

    await expect(
      runTranscriptionFlow(
        { provider, historyRepository, temporaryAudio },
        {
          audio: {
            uri: 'file:///tmp/missing-token.m4a',
            base64Audio: 'sensitive-base64-audio',
            format: 'm4a',
          },
          sourceLanguageId: 'auto',
          modelPresetId: 'balanced',
          cleanupEnabled: true,
        },
      ),
    ).rejects.toBe(sanitizedError);

    expect(provider.cleanupTranscript).not.toHaveBeenCalled();
    expect(historyRepository.createHistoryItem).not.toHaveBeenCalled();
    expect(temporaryAudio.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/missing-token.m4a',
    });
    expect(sanitizedError).toEqual({
      category: 'missing_token',
      message: 'OpenRouter API token is required.',
      provider: 'openrouter',
      retryable: false,
    });
  });

  it('preserves the STT AppError when temporary audio cleanup also fails', async () => {
    const providerError = createAppError('auth_error', 'OpenRouter authentication failed.', {
      provider: 'openrouter',
      retryable: false,
    });
    const cleanupError = new Error('Could not delete temporary audio');
    const provider = {
      transcribeAudio: jest.fn().mockRejectedValue(providerError),
      cleanupTranscript: jest.fn(),
    };
    const historyRepository = {
      createHistoryItem: jest.fn(),
    };
    const temporaryAudio = {
      cleanup: jest.fn().mockRejectedValue(cleanupError),
    };
    const audio = {
      uri: 'file:///tmp/auth-error.m4a',
      base64Audio: 'auth-error-base64',
      format: 'm4a' as const,
    };

    await expect(
      runTranscriptionFlow(
        { provider, historyRepository, temporaryAudio },
        {
          audio,
          sourceLanguageId: 'auto',
          modelPresetId: 'balanced',
          cleanupEnabled: true,
        },
      ),
    ).rejects.toBe(providerError);

    expect(historyRepository.createHistoryItem).not.toHaveBeenCalled();
    expect(temporaryAudio.cleanup).toHaveBeenCalledWith({
      uri: 'file:///tmp/auth-error.m4a',
    });
  });
});
