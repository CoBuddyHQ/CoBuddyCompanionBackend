import { readFileSync } from 'fs';
import { resolve } from 'path';

describe('Companion Backend Docker database startup', () => {
  const entrypoint = readFileSync(resolve(process.cwd(), 'docker-entrypoint.sh'), 'utf8');

  it('does not automatically accept destructive database changes in development', () => {
    expect(entrypoint).toContain('./node_modules/.bin/prisma db push');
    expect(entrypoint).not.toContain('db push --accept-data-loss');
  });

  it('uses the reviewed migration deployment command in production', () => {
    const production = entrypoint.split('\nelse\n')[0];
    expect(production).toContain('./node_modules/.bin/prisma migrate deploy');
    expect(production).not.toMatch(/npm ci|npx |db push/);
  });

  it('includes the migration CLI with the runtime dependencies', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
    expect(manifest.dependencies.prisma).toBe(manifest.dependencies['@prisma/client']);
    expect(manifest.devDependencies.prisma).toBeUndefined();
  });
});
