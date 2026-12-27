import { useEffect } from 'react';

import type { PendingRecordingStore } from './pendingRecordingStore';
import { useAppStateTransitions } from './useAppStateTransitions';
import { usePendingRecordingState } from './usePendingRecordingState';

/**
 * Enforces the retention limit for the whole app, whichever tab is open: once at launch, every
 * time the app returns to the foreground, and by a timer while it stays open. Timers do not run
 * while the app is suspended, so the foreground check covers the time spent in the background.
 */
export function usePendingRecordingRetention(store: PendingRecordingStore): void {
  const { pending, sendingOrigin } = usePendingRecordingState(store);
  const expiresAt = pending?.expiresAt;
  const isSending = sendingOrigin !== null;

  useEffect(() => {
    // Launch sweep: restore one valid kept recording and delete anything else left behind.
    store.restore();
    store.enforceRetention();
  }, [store]);

  useAppStateTransitions({ onActive: () => store.enforceRetention() });

  useEffect(() => {
    // A send in flight is never interrupted; the check runs again as soon as it ends.
    if (expiresAt === undefined || isSending) {
      return undefined;
    }

    const msUntilExpiry = store.getMsUntilExpiry();
    if (msUntilExpiry === null) {
      return undefined;
    }

    const timeoutId = setTimeout(() => store.enforceRetention(), msUntilExpiry);

    return () => clearTimeout(timeoutId);
  }, [expiresAt, isSending, store]);
}
