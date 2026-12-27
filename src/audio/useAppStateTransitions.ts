import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

type AppStateTransitionHandlers = {
  /** The app returned to the foreground. */
  readonly onActive?: () => void;
  /** The app left the foreground. Recording cannot continue there. */
  readonly onBackground?: () => void;
};

/** Calls the latest handlers when the app moves between the foreground and the background. */
export function useAppStateTransitions(handlers: AppStateTransitionHandlers): void {
  const handlersRef = useRef(handlers);

  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background') {
        handlersRef.current.onBackground?.();
      } else if (nextState === 'active') {
        handlersRef.current.onActive?.();
      }
    });

    return () => subscription.remove();
  }, []);
}
