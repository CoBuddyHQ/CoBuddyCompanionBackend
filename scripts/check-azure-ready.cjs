const { setTimeout: sleep } = require('node:timers/promises');

const endpoint =
  'https://cobuddy-companion-api-avinash-huhdawdkgjhedsgy.indiasouthcentral-01.azurewebsites.net/health/ready';

async function checkReadiness({
  request = fetch,
  delay = sleep,
  report = console.log,
  attempts = 12,
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let outcome;
    try {
      const res = await request(endpoint, {
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
        cache: 'no-store',
      });
      const isJson = /^application\/json\b/i.test(res.headers.get('content-type') ?? '');
      const response = res.status === 200 && isJson ? await res.json() : null;
      // ResponseInterceptor wraps every successful GET, including /health/ready.
      const details = response?.success === true ? response.data : null;
      const ready =
        details?.service === 'cobuddy-companion-backend' &&
        details?.status === 'ok' &&
        details?.database === 'connected' &&
        details?.redis === 'connected';
      if (ready) {
        report('Companion API, database and Redis are ready.');
        return;
      }
      outcome = `HTTP ${res.status} (${isJson ? 'JSON' : 'non-JSON'}) without a ready result`;
    } catch {
      outcome = 'no valid readiness response';
    }
    report(`Readiness attempt ${attempt}/${attempts}: ${outcome}.`);
    if (attempt < attempts) await delay(10000);
  }
  throw new Error('Companion API did not become ready after deployment.');
}

module.exports = { checkReadiness };

if (require.main === module) {
  checkReadiness().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
