import type { TranscriptionFlowResult } from '../../flows/transcriptionFlow';
import { createSpeechResultInbox } from '../speechResultInbox';

const transcription: TranscriptionFlowResult = {
  status: 'history_save_failed',
  transcript: 'Synthetic transcript.',
  notice: { code: 'history_save_failed', message: 'Synthetic notice.' },
};

describe('speech result inbox', () => {
  it('starts empty', () => {
    const inbox = createSpeechResultInbox();

    expect(inbox.takeTranscription()).toBeNull();
    expect(inbox.takeSpokenText()).toBeNull();
  });

  it('hands a waiting transcription over exactly once', () => {
    const inbox = createSpeechResultInbox();

    inbox.deliverTranscription(transcription);

    expect(inbox.takeTranscription()).toBe(transcription);
    expect(inbox.takeTranscription()).toBeNull();
  });

  it('hands waiting spoken text over exactly once', () => {
    const inbox = createSpeechResultInbox();

    inbox.deliverSpokenText({ text: 'Where is the station?', modelId: 'stt' });

    expect(inbox.takeSpokenText()).toEqual({ text: 'Where is the station?', modelId: 'stt' });
    expect(inbox.takeSpokenText()).toBeNull();
  });

  it('joins spoken text that was never collected instead of replacing it', () => {
    const inbox = createSpeechResultInbox();

    inbox.deliverSpokenText({ text: ' First part. ', modelId: 'stt-a' });
    inbox.deliverSpokenText({ text: 'Second part.', modelId: 'stt-b' });

    expect(inbox.takeSpokenText()).toEqual({ text: 'First part. Second part.', modelId: 'stt-b' });
  });

  it('keeps the two kinds of result apart', () => {
    const inbox = createSpeechResultInbox();

    inbox.deliverSpokenText({ text: 'Spoken.', modelId: 'stt' });

    expect(inbox.takeTranscription()).toBeNull();
    expect(inbox.takeSpokenText()).toMatchObject({ text: 'Spoken.' });
  });

  it('tells subscribers when a result arrives and stops after they unsubscribe', () => {
    const inbox = createSpeechResultInbox();
    const listener = jest.fn();
    const unsubscribe = inbox.subscribe(listener);

    inbox.deliverTranscription(transcription);
    inbox.deliverSpokenText({ text: 'Spoken.', modelId: 'stt' });
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    inbox.deliverTranscription(transcription);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
