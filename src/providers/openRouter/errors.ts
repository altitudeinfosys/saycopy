import { createAppError, type AppError, type AppErrorDelivery } from '../../domain/errors';

const PROVIDER = 'openrouter';

export function mapOpenRouterHttpError(status: number, payload?: unknown): AppError {
  const cause = sanitizeHttpErrorCause(status, payload);
  const delivery = getHttpErrorDelivery(status);

  switch (status) {
    case 400:
    case 422:
      return createAppError('unknown', `OpenRouter rejected the request (HTTP ${status}). Check the selected model and try a shorter recording.`, {
        provider: PROVIDER,
        retryable: false,
        delivery,
        cause,
      });
    case 403:
      return createAppError('auth_error', 'OpenRouter denied access (HTTP 403). Check your API key permissions and account restrictions.', {
        provider: PROVIDER,
        retryable: false,
        delivery,
        cause,
      });
    case 404:
      return createAppError('unknown', 'No eligible OpenRouter endpoint was found (HTTP 404). The model may be unavailable or incompatible with zero-data-retention routing. Select another model in Settings; for Auto-detect, choose a specific recording language first.', {
        provider: PROVIDER,
        retryable: false,
        delivery,
        cause,
      });
    case 413:
      return createAppError('unknown', 'OpenRouter rejected the recording because it is too large (HTTP 413). Try a shorter recording.', {
        provider: PROVIDER,
        retryable: false,
        delivery,
        cause,
      });
    case 401:
      return createAppError('auth_error', 'OpenRouter authentication failed.', {
        provider: PROVIDER,
        retryable: false,
        delivery,
        cause,
      });
    case 402:
      return createAppError('payment_required', 'OpenRouter account credits are required.', {
        provider: PROVIDER,
        retryable: false,
        delivery,
        cause,
      });
    case 429:
      return createAppError('rate_limited', 'OpenRouter rate limit was reached. Try again shortly.', {
        provider: PROVIDER,
        retryable: true,
        delivery,
        cause,
      });
    case 500:
    case 502:
    case 503:
    case 504:
    case 524:
    case 529:
      return createAppError('provider_unavailable', 'OpenRouter is temporarily unavailable.', {
        provider: PROVIDER,
        retryable: true,
        delivery,
        cause,
      });
    default:
      return createAppError('unknown', `OpenRouter request failed (HTTP ${status}). Try again or contact support with this status.`, {
        provider: PROVIDER,
        retryable: false,
        delivery,
        cause,
      });
  }
}

// A failed fetch cannot say whether the upload reached OpenRouter before the connection dropped.
export function mapOpenRouterNetworkError(_cause?: unknown): AppError {
  return createAppError('network_unavailable', 'Network connection to OpenRouter failed.', {
    provider: PROVIDER,
    retryable: true,
    delivery: 'uncertain',
  });
}

// Giving up on the wait does not stop OpenRouter from finishing the request.
export function mapOpenRouterTimeoutError(_cause?: unknown): AppError {
  return createAppError('timeout', 'OpenRouter request timed out.', {
    provider: PROVIDER,
    retryable: true,
    delivery: 'uncertain',
  });
}

// An unreadable success response means the work was most likely done.
export function mapOpenRouterMalformedResponseError(_cause?: unknown): AppError {
  return createAppError('malformed_response', 'OpenRouter returned an unreadable response.', {
    provider: PROVIDER,
    retryable: false,
    delivery: 'uncertain',
  });
}

/**
 * A 4xx answer is OpenRouter refusing the request before doing the work. Anything else (5xx,
 * gateway timeouts, unexpected statuses) can be returned after the work started upstream.
 */
function getHttpErrorDelivery(status: number): AppErrorDelivery {
  return status >= 400 && status <= 499 ? 'rejected' : 'uncertain';
}

function sanitizeHttpErrorCause(status: number, payload: unknown): OpenRouterHttpErrorCause {
  const providerError = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
  const providerErrorCode = providerError ? sanitizeDiagnosticString(providerError.code) : undefined;
  const providerErrorType = providerError ? sanitizeDiagnosticString(providerError.type) : undefined;

  return {
    httpStatus: status,
    ...(providerErrorCode ? { providerErrorCode } : {}),
    ...(providerErrorType ? { providerErrorType } : {}),
  };
}

function sanitizeDiagnosticString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(value)) {
    return undefined;
  }

  if (/(bearer|token|base64|transcript|payload)/i.test(value)) {
    return undefined;
  }

  return value;
}

type OpenRouterHttpErrorCause = {
  readonly httpStatus: number;
  readonly providerErrorCode?: string;
  readonly providerErrorType?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
