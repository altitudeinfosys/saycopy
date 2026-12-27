/**
 * Thrown when the user cancelled an operation before its result could be used. It is a
 * cancellation, not a failure: nothing is shown, saved, or reported for it.
 */
export class StaleOpenRouterOperationError extends Error {
  readonly code = 'stale_openrouter_operation';

  constructor() {
    super('OpenRouter operation was cancelled.');
    this.name = 'StaleOpenRouterOperationError';
  }
}

export function isStaleOpenRouterOperationError(
  error: unknown,
): error is StaleOpenRouterOperationError {
  return error instanceof StaleOpenRouterOperationError;
}
