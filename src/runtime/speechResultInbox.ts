import type { TranscriptionFlowResult } from '../flows/transcriptionFlow';
import type { FlowTextResult } from '../flows/types';

/**
 * Holds the result of a transcription that finished after the screen that asked for it closed.
 * A tab change unmounts the screen, but the request was already sent and paid for, so its text
 * waits here until the tab is opened again instead of being dropped and transcribed twice.
 *
 * Results stay in memory only. They are never written to disk or reported, and they are gone
 * when the app closes, like any text in an input that was not saved.
 */
export type SpeechResultInbox = {
  /** Speech transcribed for the Translate tab's text box. */
  readonly deliverSpokenText: (result: FlowTextResult) => void;
  /** A finished Transcribe-tab result, saved to history or not. */
  readonly deliverTranscription: (result: TranscriptionFlowResult) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly takeSpokenText: () => FlowTextResult | null;
  readonly takeTranscription: () => TranscriptionFlowResult | null;
};

export function createSpeechResultInbox(): SpeechResultInbox {
  let spokenText: FlowTextResult | null = null;
  let transcription: TranscriptionFlowResult | null = null;
  const listeners = new Set<() => void>();

  function notify() {
    listeners.forEach((listener) => listener());
  }

  return {
    deliverSpokenText(result) {
      // Only one send runs at a time, but text that was never collected is not overwritten.
      spokenText = spokenText
        ? { ...result, text: `${spokenText.text.trim()} ${result.text.trim()}`.trim() }
        : result;
      notify();
    },
    deliverTranscription(result) {
      transcription = result;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    takeSpokenText() {
      const result = spokenText;
      spokenText = null;

      return result;
    },
    takeTranscription() {
      const result = transcription;
      transcription = null;

      return result;
    },
  };
}
