import { getModelPreset } from '../../../domain/modelPresets';
import { createOpenRouterClient, type OpenRouterFetch } from '../client';
import {
  buildCleanupChatRequest,
  buildTranscriptionRequest,
  type OpenRouterRequestDescriptor,
} from '../requests';

type MockResponse = {
  readonly ok: boolean;
  readonly status: number;
  readonly json: () => Promise<unknown>;
};

function jsonResponse(body: unknown, status = 200): MockResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function createFetchMock(response: MockResponse): jest.MockedFunction<OpenRouterFetch> {
  return jest.fn<ReturnType<OpenRouterFetch>, Parameters<OpenRouterFetch>>(async () => response);
}

async function captureSettledState<T>(
  promise: Promise<T>,
): Promise<
  | { readonly state: 'fulfilled'; readonly value: T }
  | { readonly state: 'rejected'; readonly reason: unknown }
  | { readonly state: 'pending' }
> {
  return Promise.race([
    promise.then(
      (value) => ({ state: 'fulfilled', value }) as const,
      (reason: unknown) => ({ state: 'rejected', reason }) as const,
    ),
    Promise.resolve().then(() => ({ state: 'pending' }) as const),
  ]);
}

async function flushMicrotasks(count = 10): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

function expectSerializedErrorToBeSanitized(error: unknown): void {
  const serialized = JSON.stringify(error);

  expect(serialized).not.toContain('sk-test-token');
  expect(serialized).not.toContain('Bearer');
  expect(serialized).not.toContain('BASE64_AUDIO_PAYLOAD');
  expect(serialized).not.toContain('private transcript text');
  expect(serialized).not.toContain('raw provider payload');
}

describe('OpenRouter client', () => {
  const transcriptionRequest = buildTranscriptionRequest({
    base64Audio: 'BASE64_AUDIO',
    format: 'm4a',
    languageId: 'english',
  });

  const chatRequest = buildCleanupChatRequest({
    text: ' hello ',
    modelId: getModelPreset('balanced').currentModelCandidate,
  });

  it('fails before network when the token is missing', async () => {
    const fetchImpl = createFetchMock(jsonResponse({ text: 'ignored' }));
    const client = createOpenRouterClient({
      fetch: fetchImpl,
      getToken: async () => '   ',
    });

    await expect(client.requestTranscription(transcriptionRequest)).rejects.toEqual(
      expect.objectContaining({
        category: 'missing_token',
        provider: 'openrouter',
        retryable: false,
      }),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts transcription requests with auth and parses text responses', async () => {
    const fetchImpl = createFetchMock(jsonResponse({ text: 'Hello world.' }));
    const client = createOpenRouterClient({
      fetch: fetchImpl,
      getToken: async () => 'sk-test-token',
      baseUrl: 'https://openrouter.test',
    });

    await expect(client.requestTranscription(transcriptionRequest)).resolves.toEqual({
      text: 'Hello world.',
    });

    expect(fetchImpl).toHaveBeenCalledWith('https://openrouter.test/api/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(transcriptionRequest.body),
      signal: expect.any(Object),
    });
  });

  it('posts chat requests with auth and parses assistant content responses', async () => {
    const fetchImpl = createFetchMock(
      jsonResponse({
        choices: [{ finish_reason: 'stop', message: { content: 'Hello.' } }],
      }),
    );
    const client = createOpenRouterClient({
      fetch: fetchImpl,
      getToken: async () => 'sk-test-token',
      baseUrl: 'https://openrouter.test/',
    });

    await expect(client.requestChatCompletion(chatRequest)).resolves.toEqual({
      content: 'Hello.',
      finishReason: 'stop',
    });

    expect(fetchImpl).toHaveBeenCalledWith('https://openrouter.test/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(chatRequest.body),
      signal: expect.any(Object),
    });
  });

  it('maps HTTP errors through the OpenRouter error mapper', async () => {
    const fetchImpl = createFetchMock(
      jsonResponse({ error: { message: 'raw sk-test-token payload' } }, 429),
    );
    const client = createOpenRouterClient({
      fetch: fetchImpl,
      getToken: async () => 'sk-test-token',
      retryDelaysMs: [],
    });

    await expect(client.requestTranscription(transcriptionRequest)).rejects.toEqual(
      expect.objectContaining({
        category: 'rate_limited',
        provider: 'openrouter',
        retryable: true,
      }),
    );
  });

  it.each([
    [429, 'rate_limited'],
    [503, 'provider_unavailable'],
  ] as const)('maps non-JSON HTTP %i responses by status', async (status, category) => {
    const fetchImpl = createFetchMock({
      ok: false,
      status,
      json: async () => {
        throw new SyntaxError(
          'raw provider payload Bearer sk-test-token BASE64_AUDIO_PAYLOAD private transcript text',
        );
      },
    });
    const client = createOpenRouterClient({
      fetch: fetchImpl,
      getToken: async () => 'sk-test-token',
      retryDelaysMs: [],
    });

    let caughtError: unknown;
    try {
      await client.requestTranscription(transcriptionRequest);
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toEqual(
      expect.objectContaining({
        category,
        provider: 'openrouter',
        retryable: true,
      }),
    );
    expectSerializedErrorToBeSanitized(caughtError);
  });

  it('maps network failures through the OpenRouter error mapper', async () => {
    const fetchImpl = jest.fn(async () => {
      throw new TypeError('Network request failed with sk-test-token');
    });
    const client = createOpenRouterClient({
      fetch: fetchImpl,
      getToken: async () => 'sk-test-token',
      retryDelaysMs: [],
    });

    await expect(client.requestTranscription(transcriptionRequest)).rejects.toEqual(
      expect.objectContaining({
        category: 'network_unavailable',
        provider: 'openrouter',
        retryable: true,
      }),
    );
  });

  it('maps malformed JSON and malformed success shapes', async () => {
    const malformedJsonFetch = createFetchMock({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });
    const malformedShapeFetch = createFetchMock(jsonResponse({ choices: [] }));

    await expect(
      createOpenRouterClient({
        fetch: malformedJsonFetch,
        getToken: async () => 'sk-test-token',
      }).requestTranscription(transcriptionRequest),
    ).rejects.toEqual(expect.objectContaining({ category: 'malformed_response' }));

    await expect(
      createOpenRouterClient({
        fetch: malformedShapeFetch,
        getToken: async () => 'sk-test-token',
      }).requestChatCompletion(chatRequest),
    ).rejects.toEqual(expect.objectContaining({ category: 'malformed_response' }));
  });

  it('aborts requests after the configured timeout', async () => {
    jest.useFakeTimers();

    try {
      const fetchImpl: jest.MockedFunction<OpenRouterFetch> = jest.fn(
        async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Request aborted', 'AbortError'));
            });
          }),
      );
      const client = createOpenRouterClient({
        fetch: fetchImpl,
        getToken: async () => 'sk-test-token',
        transcriptionTimeoutMs: 50,
      });

      const result = client.requestTranscription(transcriptionRequest);
      await Promise.resolve();
      jest.advanceTimersByTime(50);

      await expect(result).rejects.toEqual(
        expect.objectContaining({
          category: 'timeout',
          provider: 'openrouter',
          retryable: true,
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects with timeout when fetch never settles and ignores abort signals', async () => {
    jest.useFakeTimers();

    try {
      const fetchImpl: jest.MockedFunction<OpenRouterFetch> = jest.fn<
        ReturnType<OpenRouterFetch>,
        Parameters<OpenRouterFetch>
      >(async () => new Promise(() => undefined));
      const client = createOpenRouterClient({
        fetch: fetchImpl,
        getToken: async () => 'sk-test-token',
        transcriptionTimeoutMs: 50,
      });

      const result = client.requestTranscription(transcriptionRequest);
      await flushMicrotasks();
      expect(fetchImpl).toHaveBeenCalled();
      jest.advanceTimersByTime(50);
      await flushMicrotasks();

      await expect(captureSettledState(result)).resolves.toEqual({
        state: 'rejected',
        reason: expect.objectContaining({
          category: 'timeout',
          provider: 'openrouter',
          retryable: true,
        }),
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects with timeout when response JSON parsing never settles', async () => {
    jest.useFakeTimers();

    try {
      const jsonMock = jest.fn(async () => new Promise(() => undefined));
      const fetchImpl = createFetchMock({
        ok: true,
        status: 200,
        json: jsonMock,
      });
      const client = createOpenRouterClient({
        fetch: fetchImpl,
        getToken: async () => 'sk-test-token',
        transcriptionTimeoutMs: 50,
      });

      const result = client.requestTranscription(transcriptionRequest);
      await flushMicrotasks();
      expect(jsonMock).toHaveBeenCalled();
      jest.advanceTimersByTime(50);
      await flushMicrotasks();

      await expect(captureSettledState(result)).resolves.toEqual({
        state: 'rejected',
        reason: expect.objectContaining({
          category: 'timeout',
          provider: 'openrouter',
          retryable: true,
        }),
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('preserves request descriptor body typing for callers', () => {
    if (false) {
      const wrongRequest: OpenRouterRequestDescriptor<{ readonly wrong: true }> = {
        path: '/api/v1/audio/transcriptions',
        method: 'POST',
        body: { wrong: true },
      };
      const client = createOpenRouterClient({
        fetch: createFetchMock(jsonResponse({ text: 'ignored' })),
        getToken: async () => 'sk-test-token',
      });

      // @ts-expect-error Transcription calls require a transcription request descriptor.
      client.requestTranscription(wrongRequest);
    }
  });

  describe('transient failure retries', () => {
    function createSequencedFetch(
      ...steps: readonly (MockResponse | Error)[]
    ): jest.MockedFunction<OpenRouterFetch> {
      const queue = [...steps];

      return jest.fn<ReturnType<OpenRouterFetch>, Parameters<OpenRouterFetch>>(async () => {
        const step = queue.shift();
        if (!step) {
          throw new Error('Unexpected extra fetch');
        }
        if (step instanceof Error) {
          throw step;
        }

        return step;
      });
    }

    it('retries a rate-limit refusal with backoff before succeeding', async () => {
      const fetchImpl = createSequencedFetch(
        jsonResponse({}, 429),
        jsonResponse({}, 429),
        jsonResponse({ text: 'hello after retries' }),
      );
      const sleep = jest.fn(async () => undefined);
      const client = createOpenRouterClient({
        fetch: fetchImpl,
        getToken: async () => 'sk-test-token',
        sleep,
      });

      await expect(client.requestTranscription(transcriptionRequest)).resolves.toEqual({
        text: 'hello after retries',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls).toEqual([[500], [1500]]);
    });

    it.each([
      ['a dropped connection', new TypeError('Network request failed'), 'network_unavailable'],
      ['HTTP 500', jsonResponse({}, 500), 'provider_unavailable'],
      ['HTTP 502', jsonResponse({}, 502), 'provider_unavailable'],
      ['HTTP 503', jsonResponse({}, 503), 'provider_unavailable'],
      ['HTTP 504', jsonResponse({}, 504), 'provider_unavailable'],
      ['HTTP 524', jsonResponse({}, 524), 'provider_unavailable'],
      ['an unreadable success response', jsonResponse({ unexpected: true }), 'malformed_response'],
    ] as const)(
      'never repeats a paid request on its own after %s',
      async (_label, step, category) => {
        const sleep = jest.fn(async () => undefined);

        for (const request of ['transcription', 'chat'] as const) {
          const fetchImpl = createSequencedFetch(step);
          const client = createOpenRouterClient({
            fetch: fetchImpl,
            getToken: async () => 'sk-test-token',
            sleep,
          });
          const result =
            request === 'transcription'
              ? client.requestTranscription(transcriptionRequest)
              : client.requestChatCompletion(chatRequest);

          await expect(result).rejects.toEqual(
            expect.objectContaining({ category, delivery: 'uncertain' }),
          );
          expect(fetchImpl).toHaveBeenCalledTimes(1);
        }

        expect(sleep).not.toHaveBeenCalled();
      },
    );

    it('marks a missing token as never sent and a refusal as rejected', async () => {
      const unusedFetch = createSequencedFetch();
      const withoutToken = createOpenRouterClient({
        fetch: unusedFetch,
        getToken: async () => null,
      });

      await expect(withoutToken.requestTranscription(transcriptionRequest)).rejects.toEqual(
        expect.objectContaining({ category: 'missing_token', delivery: 'not_sent' }),
      );
      expect(unusedFetch).not.toHaveBeenCalled();

      const refusedFetch = createSequencedFetch(jsonResponse({}, 402));
      const refused = createOpenRouterClient({
        fetch: refusedFetch,
        getToken: async () => 'sk-test-token',
      });

      await expect(refused.requestTranscription(transcriptionRequest)).rejects.toEqual(
        expect.objectContaining({ category: 'payment_required', delivery: 'rejected' }),
      );
      expect(refusedFetch).toHaveBeenCalledTimes(1);
    });

    it('gives up after two retries and reports the last transient error', async () => {
      const fetchImpl = createSequencedFetch(
        jsonResponse({}, 429),
        jsonResponse({}, 429),
        jsonResponse({}, 429),
      );
      const client = createOpenRouterClient({
        fetch: fetchImpl,
        getToken: async () => 'sk-test-token',
        sleep: async () => undefined,
      });

      await expect(client.requestChatCompletion(chatRequest)).rejects.toEqual(
        expect.objectContaining({ category: 'rate_limited' }),
      );
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it.each([
      [401, 'auth_error'],
      [402, 'payment_required'],
      [400, 'unknown'],
    ] as const)('does not retry HTTP %i', async (status, category) => {
      const fetchImpl = createSequencedFetch(jsonResponse({}, status));
      const sleep = jest.fn(async () => undefined);
      const client = createOpenRouterClient({
        fetch: fetchImpl,
        getToken: async () => 'sk-test-token',
        sleep,
      });

      await expect(client.requestChatCompletion(chatRequest)).rejects.toEqual(
        expect.objectContaining({ category }),
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it('does not retry timeouts and uses the longer timeout for audio uploads', async () => {
      jest.useFakeTimers();

      try {
        const fetchImpl: jest.MockedFunction<OpenRouterFetch> = jest.fn<
          ReturnType<OpenRouterFetch>,
          Parameters<OpenRouterFetch>
        >(async () => new Promise(() => undefined));
        const client = createOpenRouterClient({
          fetch: fetchImpl,
          getToken: async () => 'sk-test-token',
          timeoutMs: 50,
          transcriptionTimeoutMs: 200,
        });

        const result = client.requestTranscription(transcriptionRequest);
        await flushMicrotasks();
        jest.advanceTimersByTime(50);
        await flushMicrotasks();
        await expect(captureSettledState(result)).resolves.toEqual({ state: 'pending' });

        jest.advanceTimersByTime(150);
        await flushMicrotasks();
        await expect(captureSettledState(result)).resolves.toEqual({
          state: 'rejected',
          reason: expect.objectContaining({ category: 'timeout' }),
        });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
