const assert = require('node:assert/strict');
const { test } = require('node:test');
const handler = require('../website/api/contact.js');

test('contact delivery preserves responses without logging provider or user content', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const read = t.mock.fn(async () => { throw new Error('CANARY_RESPONSE'); });
  const send = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('CANARY_KEY CANARY_EMAIL CANARY_MESSAGE');
  });
  const previous = process.env;
  process.env = { RESEND_API_KEY: 'CANARY_KEY', CONTACT_TO_EMAIL: 'support@example.invalid' };
  t.after(() => { process.env = previous; });

  async function submit(status, body) {
    const response = { setHeader() {}, end(data) { this.body = JSON.parse(data); } };
    await handler({ method: 'POST', headers: { origin: 'https://saycopy.app' },
      body: { name: 'CANARY_USER', email: 'CANARY_EMAIL@example.invalid', topic: 'Support',
        message: 'CANARY_MESSAGE', startedAt: Date.now() - 5000 } }, response);
    assert.equal(response.statusCode, status);
    assert.deepEqual(response.body, body);
  }

  const failure = { error: 'We could not send your message. Please try again.' };
  await submit(502, failure);
  send.mock.mockImplementation(async () => ({ ok: false, status: 400, text: read }));
  await submit(502, failure);
  send.mock.mockImplementation(async () => ({ ok: true }));
  await submit(200, { success: true });
  delete process.env.RESEND_API_KEY;
  await submit(503, { error: 'Contact is temporarily unavailable. Please try again later.' });
  assert.equal(send.mock.callCount(), 3);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['SayCopy contact delivery failed: transport error.'],
    ['SayCopy contact delivery failed: provider rejection.'],
    ['SayCopy contact form is missing its email configuration.'],
  ]);
});
