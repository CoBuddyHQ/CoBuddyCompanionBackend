"""Classify App Service container failures. Never print the profile or raw logs."""
import base64
import http.client
import json
import os
import re
import xml.etree.ElementTree as ET

SCM = 'cobuddy-companion-api-avinash-huhdawdkgjhedsgy.scm.indiasouthcentral-01.azurewebsites.net'
LOG_PATH = '/api/vfs/LogFiles/'
LIMIT = 512 * 1024
SIGNALS = {
    'image pull failed': r'ImagePullFailure|failed to pull|pull.*failed|manifest unknown|unauthorized:|denied:|image pull error',
    'image pulled': r'pulled image|pull image successful|successfully pulled',
    'container start': r'starting container|container starting|container is running',
    'container exited': r'container.*(exit|terminated)|failed during site startup',
    'startup probe failed': r'startup probe failed|did not respond|failed to start within|failed to respond',
    'startup probe passed': r'startup probe succeeded|initialized successfully',
    'storage exhausted': r'ENOSPC|no space left',
    'memory limit': r'out of memory|oomkill|exit code[: ]+137',
    'missing runtime dependency': r'cannot find module|MODULE_NOT_FOUND|client missing|executable file not found',
    'prisma config or engine': r'failed to load config|query engine|schema engine|prismaconfigenverror',
    'prisma migration started': r'Applying reviewed|applying migration|migrations found',
    'prisma migration complete': r'no pending migrations|migrations have been successfully applied',
    'prisma db push blocked': r'data loss|accept-data-loss|unique constraint covering',
    'booking ref migration': r'20261213120000_booking_ref',
    'schema conflict': r'already exists|duplicate column|42701|42P07',
    'database permissions': r'permission denied for|must be owner',
    'network or TLS': r'ECONNREFUSED|ETIMEDOUT|ENOTFOUND|certificate verify failed',
    'application startup': r'Starting Companion API|Starting Nest application',
    'application ready': r'application successfully started|companion.*running on',
    'dependency injection': r"Nest can.t resolve|UnknownDependenciesException",
    'production config rejected': r'Startup blocked',
    'invalid port': r'EADDRINUSE|EACCES: permission denied, listen',
    'runtime exception': r'TypeError:|ReferenceError:|SyntaxError:|UnhandledPromiseRejection',
}
for code in ('P1000','P1001','P1002','P1010','P1012','P1017','P2002','P2021','P2022','P3005','P3009','P3018'):
    SIGNALS[code] = rf'\b{code}\b'
for key in ('DATABASE_URL','JWT_SECRET','REDIS_URL','ADMIN_API_URL','CUSTOMER_API_URL',
            'INTERNAL_SERVICE_SECRET','RAZORPAY_KEY_ID','OTP_TEST_BYPASS_ENABLED'):
    SIGNALS['check ' + key] = r'Startup blocked:[^\n]*\b' + key + r'\b'
for port in ('80','8080','4001'):
    SIGNALS['port ' + port] = rf'(?:port[ :=]+|listening on :|localhost:){port}\b'


# Keep this mapping in sync with docker-entrypoint.sh. Codes 1, 126, 127 and
# 137 are generic process / platform exits rather than migration stage codes.
STAGES = {
    40: 'missing-runtime', 41: 'previous-migration-failed', 42: 'migration-failed',
    43: 'missing-baseline', 44: 'db-auth', 45: 'db-unreachable', 46: 'db-permission',
    47: 'schema-config', 48: 'migration-error',
    50: 'missing-environment', 51: 'invalid-production-config',
    52: 'placeholder-secret', 53: 'database-probe', 54: 'test-otp-enabled',
    55: 'redis-config', 56: 'internal-service-config', 57: 'admin-url', 58: 'customer-url',
}
for code, label in {**STAGES, 0:'clean exit', 1:'process error', 126:'not executable',
                    127:'missing command', 137:'killed', 139:'segfault', 143:'terminated'}.items():
    SIGNALS[label] = rf'exit code[: =]+{code}\b'
SIGNALS.update({
    'site stopped': r'site.*stopped',
    'image pull started': r'pulling image',
    'image pull issue': r'registry error|failed to download|imagepull|invalid reference format',
    'start failed': r'container failed to start|container start.*failed|containerstartupfailure',
    'container terminated': r'container.*terminated',
    'early startup failure': r'startup probe failed after [0-9](?:\.\d+)? seconds',
    'startup timed out': r'startup probe failed after [1-9]\d{2}(?:\.\d+)? seconds',
})


def classify(log):
    # Only static, reviewed labels may reach Actions output. Show them in
    # last-seen order, so earlier failures can be distinguished from recovery.
    events = {}
    for label, pattern in SIGNALS.items():
        for match in re.finditer(pattern, log, re.I):
            events[label] = match.start()
    return sorted(events, key=events.get)


def read(path, auth, tail=False):
    # Fixed HTTPS origin. Do not follow redirects or URLs returned in metadata.
    conn = http.client.HTTPSConnection(SCM, timeout=10)
    try:
        headers = {'Authorization': auth}
        if tail:
            headers['Range'] = f'bytes=-{LIMIT}'
        conn.request('GET', LOG_PATH + path, headers=headers)
        res = conn.getresponse()
        if res.status not in (200, 206):
            print('Azure startup diagnostics unavailable, HTTP', res.status)
            return b''
        return res.read(LIMIT)
    finally:
        conn.close()


def main():
    profiles = ET.fromstring(os.environ.pop('AZURE_WEBAPP_PUBLISH_PROFILE'))
    profile = next(p for p in profiles.iter('publishProfile')
                   if p.get('publishMethod') in ('MSDeploy', 'ZipDeploy')
                   and p.get('publishUrl', '').lower() in (SCM, SCM + ':443', 'https://' + SCM + ':443', 'https://' + SCM))
    token = (profile.attrib['userName'] + ':' + profile.attrib['userPWD']).encode()
    auth = 'Basic ' + base64.b64encode(token).decode('ascii')
    files = json.loads(read('', auth) or b'[]')
    if any(f.get('name') == 'companion-startup.log' for f in files):
        phase = read('companion-startup.log', auth).decode(errors='ignore').strip()
        for known in [*STAGES.values(), 'checking-runtime', 'migrating', 'starting-api']:
            if phase == known:
                print('Last recorded startup stage:', known)
    logs = sorted((f for f in files if re.fullmatch(r'[a-zA-Z0-9_.-]+_docker\.log', f['name'])
                   and 'scm' not in f['name'].lower() and f.get('size', 0) > 0),
                  key=lambda f: f['mtime'], reverse=True)
    if not logs:
        print('No container logs available.')
    for entry in logs[:4]:
        kind = 'application' if '_default_' in entry['name'] else 'platform'
        data = read(entry['name'], auth, entry['size'] > LIMIT)
        log = data.decode(errors='ignore')
        print('Azure startup', kind, classify(log[-24000:]) or 'no known markers')


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Never include exception text, raw XML, headers, filenames or log lines.
        print('Startup summary unavailable. Review App Service diagnostics in Azure.')
