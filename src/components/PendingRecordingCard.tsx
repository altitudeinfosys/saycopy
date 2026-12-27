import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  PENDING_RECORDING_MAX_AGE_LABEL,
  RECORDING_NOT_READY_MESSAGE,
  type PendingRecording,
  type PendingRecordingOrigin,
} from '../audio/pendingRecordingStore';

type PendingRecordingCardProps = {
  readonly isSending?: boolean;
  readonly onDiscard: () => void;
  readonly onSend: () => void;
  readonly pending: PendingRecording;
};

export const PENDING_RECORDING_TITLE = 'Recording kept on this device';

export const PENDING_RECORDING_RETENTION_NOTE = `Stored only on this device. It is deleted when it is transcribed or discarded, or automatically after ${PENDING_RECORDING_MAX_AGE_LABEL}.`;

export const MISSING_PROVIDER_KEY_MESSAGE =
  'Add your OpenRouter token in Settings before recording.';

export const DISCARD_FAILED_MESSAGE = 'Could not delete the recording. Try again.';

export const SEND_NOT_STARTED_MESSAGE = `${RECORDING_NOT_READY_MESSAGE} Nothing was sent to OpenRouter. Try again.`;

const ORIGIN_TAB_LABELS: Record<PendingRecordingOrigin, string> = {
  transcribe: 'Transcribe',
  translate: 'Translate',
};

/** Shown when recording is requested while another recording is still waiting for a decision. */
export function getPendingRecordingBlockMessage(pending: PendingRecording): string {
  return `A recording is waiting on the ${ORIGIN_TAB_LABELS[pending.origin]} tab. Send or discard it before recording again.`;
}

export function getPendingRecordingCopy(pending: PendingRecording): {
  readonly body: string;
  readonly sendLabel: string;
} {
  switch (pending.reason) {
    case 'interrupted':
      return {
        body: 'Recording stopped before it was sent. Nothing was sent to OpenRouter.',
        sendLabel: 'Transcribe recording',
      };
    case 'not_sent':
      return {
        body: `${pending.message ?? 'Transcription could not start.'} Nothing was sent to OpenRouter.`,
        sendLabel: 'Try again',
      };
    case 'rejected':
      return {
        body: `${pending.message ?? 'OpenRouter did not accept the request.'} OpenRouter did not process this recording.`,
        sendLabel: 'Try again',
      };
    case 'uncertain':
      return {
        body: `${pending.message ?? 'Transcription did not finish.'} SayCopy cannot confirm whether OpenRouter processed this recording. Sending it again may be charged a second time.`,
        sendLabel: 'Send again',
      };
  }
}

export default function PendingRecordingCard({
  isSending = false,
  onDiscard,
  onSend,
  pending,
}: PendingRecordingCardProps) {
  const { body, sendLabel } = getPendingRecordingCopy(pending);

  return (
    <View style={styles.card} testID="pending-recording-card">
      <Text accessibilityRole="header" style={styles.title}>
        {PENDING_RECORDING_TITLE}
      </Text>
      <Text accessibilityLiveRegion="assertive" accessibilityRole="alert" style={styles.body}>
        {body}
      </Text>
      <Text style={styles.note}>{PENDING_RECORDING_RETENTION_NOTE}</Text>
      <View style={styles.actions}>
        <Pressable
          accessibilityLabel={sendLabel}
          accessibilityRole="button"
          accessibilityState={{ disabled: isSending }}
          disabled={isSending}
          onPress={onSend}
          style={[styles.primaryButton, isSending && styles.disabled]}
        >
          <Text style={styles.primaryButtonText}>{sendLabel}</Text>
        </Pressable>
        <Pressable
          accessibilityLabel="Discard recording"
          accessibilityRole="button"
          accessibilityState={{ disabled: isSending }}
          disabled={isSending}
          onPress={onDiscard}
          style={[styles.secondaryButton, isSending && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Discard recording</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#FFFBEB',
    borderColor: '#FCD34D',
    borderRadius: 14,
    borderWidth: 1,
    gap: 10,
    padding: 16,
  },
  title: {
    color: '#111827',
    fontSize: 16,
    fontWeight: '800',
  },
  body: {
    color: '#78350F',
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 20,
  },
  note: {
    color: '#64748B',
    fontSize: 12,
    fontWeight: '700',
    lineHeight: 17,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 4,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: '#111827',
    borderRadius: 10,
    flexGrow: 1,
    justifyContent: 'center',
    minHeight: 46,
    paddingHorizontal: 16,
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
  },
  secondaryButton: {
    alignItems: 'center',
    borderColor: '#B91C1C',
    borderRadius: 10,
    borderWidth: 1,
    flexGrow: 1,
    justifyContent: 'center',
    minHeight: 46,
    paddingHorizontal: 16,
  },
  secondaryButtonText: {
    color: '#B91C1C',
    fontSize: 14,
    fontWeight: '800',
  },
  disabled: {
    opacity: 0.5,
  },
});
