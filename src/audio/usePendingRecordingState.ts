import { useSyncExternalStore } from 'react';

import {
  EMPTY_PENDING_RECORDING_STATE,
  type PendingRecordingState,
  type PendingRecordingStore,
} from './pendingRecordingStore';

const subscribeToNothing = () => () => undefined;
const getEmptyState = () => EMPTY_PENDING_RECORDING_STATE;

/** Reads the retained recording, or an empty state when a screen is rendered without a store. */
export function usePendingRecordingState(store?: PendingRecordingStore): PendingRecordingState {
  return useSyncExternalStore(
    store?.subscribe ?? subscribeToNothing,
    store?.getState ?? getEmptyState,
    store?.getState ?? getEmptyState,
  );
}
