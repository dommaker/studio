import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';

const exposures = [
  ['direct-listener', { HOST: '0.0.0.0' }],
  ['declared-external', { HOST: '127.0.0.1', STUDIO_EXTERNAL_EXPOSURE: 'true' }],
  ['trusted-reverse-proxy', { HOST: '127.0.0.1', STUDIO_TRUSTED_REVERSE_PROXY: 'true' }],
  ['cloudflare-tunnel', { HOST: '127.0.0.1', CLOUDFLARED_ENABLED: 'true' }],
] as const;
const environments = ['development', 'test', 'production'] as const;

describe('external access Lurk Wall', () => {
  it.each(exposures.flatMap(([exposure, config]) => environments.map(NODE_ENV => [exposure, NODE_ENV, config] as const)))(
    '%s rejects anonymous business reads and checks selected public routes in NODE_ENV=%s',
    async (_exposure, NODE_ENV, config) => {
      const apiRoot = path.resolve(__dirname, '../..');
      const result = await new Promise<{ code: number | null; output: string }>((resolve) => {
        const child = spawn(path.resolve(apiRoot, 'node_modules/.bin/tsx'), [path.resolve(__dirname, 'external-access.probe.ts')], {
          cwd: apiRoot,
          env: {
            ...process.env,
            ...config,
            NODE_ENV,
            STUDIO_AUTH: 'on',
            CLOUDFLARED_ENABLED: config.HOST === '127.0.0.1' && 'CLOUDFLARED_ENABLED' in config ? config.CLOUDFLARED_ENABLED : 'false',
            STUDIO_EXTERNAL_EXPOSURE: 'STUDIO_EXTERNAL_EXPOSURE' in config ? config.STUDIO_EXTERNAL_EXPOSURE : 'false',
            STUDIO_TRUSTED_REVERSE_PROXY: 'STUDIO_TRUSTED_REVERSE_PROXY' in config ? config.STUDIO_TRUSTED_REVERSE_PROXY : 'false',
            REGISTER_ENABLED: 'false',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', chunk => { output += String(chunk); });
        child.stderr.on('data', chunk => { output += String(chunk); });
        child.on('close', code => resolve({ code, output }));
      });

      expect(result.code, result.output.slice(-4000)).toBe(0);
    },
    120_000,
  );
});
