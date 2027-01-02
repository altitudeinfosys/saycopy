import * as Sentry from '@sentry/react-native';
import type { ErrorEvent, StackFrame } from '@sentry/core';

import { isAppErrorCategory, isAppErrorDelivery } from '../domain/errors';
import { configureErrorReporting, isReportingOperation } from './errorReporting';

const mechanisms = new Set(['generic', 'onerror', 'onunhandledrejection', 'react', 'auto.core.react']);
const bundles = new Set(['index.bundle', 'index.android.bundle', 'main.jsbundle', 'index.ios.bundle']);

function isSafeTag(key: string, value: string): boolean {
  switch (key) {
    case 'operation': return isReportingOperation(value);
    case 'category': return isAppErrorCategory(value);
    case 'provider': return value === 'openrouter';
    case 'retryable': return value === 'true' || value === 'false';
    case 'httpStatus': return /^[1-5][0-9]{2}$/.test(value);
    case 'delivery': return isAppErrorDelivery(value);
    default: return false;
  }
}

/** Reconstruct rather than redact: newly added SDK fields cannot leak content. */
export function scrubErrorEvent(event: ErrorEvent): ErrorEvent {
  const tags: Record<string, string> = {};
  for (const [key, raw] of Object.entries(event.tags ?? {})) {
    if (typeof raw !== 'string' && typeof raw !== 'boolean' && typeof raw !== 'number') continue;
    const value = String(raw);
    if (isSafeTag(key, value)) tags[key] = value;
  }
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    release: event.release,
    dist: event.dist,
    environment: event.environment,
    level: event.level ?? 'error',
    tags,
    debug_meta: {
      images: event.debug_meta?.images?.flatMap((image) =>
        image.type === 'sourcemap' && /^[a-fA-F0-9-]{32,36}$/.test(image.debug_id)
          ? [{ type: 'sourcemap' as const, debug_id: image.debug_id,
            code_file: scrubFrame({ filename: image.code_file }).filename ?? 'index.bundle' }]
          : [],
      ),
    },
    exception: {
      values: (event.exception?.values ?? [{}]).map((exception) => ({
        type: 'ApplicationError',
        value: tags.operation
          ? `${tags.operation} failed (${tags.category ?? 'unknown'}).`
          : 'Unhandled application error.',
        mechanism: exception.mechanism ? {
          type: mechanisms.has(exception.mechanism.type) ? exception.mechanism.type : 'generic',
          handled: typeof exception.mechanism.handled === 'boolean' ? exception.mechanism.handled : undefined,
        } : undefined,
        stacktrace: exception.stacktrace ? {
          frames: exception.stacktrace.frames?.map(scrubFrame),
        } : undefined,
      })),
    },
  };
}

function scrubFrame(frame: StackFrame): StackFrame {
  // Preserve bundle locations for source maps, excluding query strings and local paths.
  const filename = typeof frame.filename === 'string'
    ? frame.filename.split(/[?#]/)[0].split('/').pop() : undefined;
  return {
    filename: filename && bundles.has(filename) ? filename : undefined,
    lineno: Number.isSafeInteger(frame.lineno) ? frame.lineno : undefined,
    colno: Number.isSafeInteger(frame.colno) ? frame.colno : undefined,
    in_app: typeof frame.in_app === 'boolean' ? frame.in_app : undefined,
  };
}

export function initializeSentry(): void {
  const dsn = process.env.EXPO_PUBLIC_SENTRY_DSN;
  if (!dsn) return; // Local development can run without a DSN; EAS builds require it.
  Sentry.init({
    dsn,
    environment: process.env.EXPO_PUBLIC_APP_ENVIRONMENT ?? 'development',
    sendDefaultPii: false,
    sampleRate: 1,
    tracesSampleRate: 0,
    tracePropagationTargets: [],
    enableLogs: false,
    enableNativeCrashHandling: true,
    enableAutoSessionTracking: false,
    enableAutoPerformanceTracing: false,
    enableCaptureFailedRequests: false,
    attachScreenshot: false,
    attachViewHierarchy: false,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    beforeSend: scrubErrorEvent,
    beforeSendTransaction: () => null,
    integrations: (defaults) => defaults.filter((integration) =>
      !['Breadcrumbs', 'HttpClient', 'UserInteraction', 'MobileReplay', 'Dedupe'].includes(integration.name),
    ),
  });
  configureErrorReporting((error, diagnostics) => {
    Sentry.captureException(error, { tags: { ...diagnostics } });
  });
}
