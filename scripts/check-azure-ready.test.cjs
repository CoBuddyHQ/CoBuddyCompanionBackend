const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkReadiness } = require('./check-azure-ready.cjs');

const noDelay = async () => {};
const healthy = {
  service: 'cobuddy-companion-backend',
  status: 'ok',
  database: 'connected',
  redis: 'connected',
};

test('requires the intended Companion service, database and Redis', async () => {
  let count = 0;
  await checkReadiness({
    request: async () => {
      count++;
      return Response.json({ success: true, data: healthy });
    },
    delay: noDelay,
    report: () => {},
  });
  assert.equal(count, 1);
});

test('retries an Azure HTML 503 and succeeds only when the API is ready', async () => {
  let count = 0;
  const messages = [];
  await checkReadiness({
    request: async () => ++count === 1
      ? new Response('sensitive response body', { status: 503, headers: { 'Content-Type': 'text/html' } })
      : Response.json({ success: true, data: healthy }),
    delay: noDelay,
    report: (line) => messages.push(line),
  });
  assert.equal(count, 2);
  assert.match(messages[0], /503 \(non-JSON\)/);
  assert.doesNotMatch(messages.join(' '), /sensitive response/);
});

test('fails closed on a JSON 200 when Redis or the service identity is wrong', async () => {
  const variants = [
    { ...healthy, redis: 'not_configured' },
    { ...healthy, database: 'disconnected' },
    { ...healthy, service: 'other-api' },
  ];
  for (const detail of variants) {
    await assert.rejects(checkReadiness({
      request: async () => Response.json({ success: true, data: detail }),
      delay: noDelay,
      report: () => {},
      attempts: 2,
    }), /did not become ready/);
  }
});

test('rejects missing or failed envelopes and non-200 responses', async () => {
  for (const [body, status] of [
    [healthy, 200],
    [{ success: false, data: healthy }, 200],
    [{ success: true, data: healthy }, 202],
    [{ success: true, data: healthy }, 503],
  ]) {
    await assert.rejects(checkReadiness({
      request: async () => Response.json(body, { status }),
      report: () => {},
      attempts: 1,
    }), /did not become ready/);
  }
});
