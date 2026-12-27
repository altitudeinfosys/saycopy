export const APP_ERROR_CATEGORIES = [
  'missing_token',
  'microphone_permission_denied',
  'network_unavailable',
  'timeout',
  'auth_error',
  'payment_required',
  'rate_limited',
  'provider_unavailable',
  'malformed_response',
  'unknown',
] as const;

export type AppErrorCategory = (typeof APP_ERROR_CATEGORIES)[number];

/**
 * What is known about a provider request when it failed:
 * - `not_sent`: the failure happened before any request left the device.
 * - `rejected`: the provider answered with a refusal, so it did not do the work.
 * - `uncertain`: the request was sent and its outcome is unknown or unusable. The provider may
 *   have completed (and billed) the work, so it must never be repeated without the user asking.
 */
export const APP_ERROR_DELIVERIES = ['not_sent', 'rejected', 'uncertain'] as const;

export type AppErrorDelivery = (typeof APP_ERROR_DELIVERIES)[number];

export type AppError = {
  readonly category: AppErrorCategory;
  readonly message: string;
  readonly provider?: string;
  readonly retryable?: boolean;
  readonly delivery?: AppErrorDelivery;
  readonly cause?: unknown;
};

export type AppErrorOptions = Omit<AppError, 'category' | 'message'>;

const APP_ERROR_CATEGORY_SET: ReadonlySet<string> = new Set(APP_ERROR_CATEGORIES);

export function isAppErrorCategory(value: string): value is AppErrorCategory {
  return APP_ERROR_CATEGORY_SET.has(value);
}

const APP_ERROR_DELIVERY_SET: ReadonlySet<string> = new Set(APP_ERROR_DELIVERIES);

export function isAppErrorDelivery(value: unknown): value is AppErrorDelivery {
  return typeof value === 'string' && APP_ERROR_DELIVERY_SET.has(value);
}

export function isAppError(value: unknown): value is AppError {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Partial<AppError>;
  return (
    typeof candidate.category === 'string' &&
    isAppErrorCategory(candidate.category) &&
    typeof candidate.message === 'string'
  );
}

export function createAppError(
  category: AppErrorCategory,
  message: string,
  options: AppErrorOptions = {},
): AppError {
  return {
    ...options,
    category,
    message,
  };
}
