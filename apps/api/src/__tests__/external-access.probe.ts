import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const dataDir = mkdtempSync(path.join(tmpdir(), 'studio-external-access-'));
process.env.STUDIO_DATA_DIR = dataDir;
process.env.JWT_SECRET = 'test-only-external-access-secret';
delete process.env.DISCORD_PUBLIC_KEY;
delete process.env.DEPLOY_WEBHOOK_SECRET;
delete process.env.DEPLOY_SCRIPT;

async function main(): Promise<void> {
  const [{ app, registerRoutes }, { assertExposurePolicy }] = await Promise.all([
    import('../app.js'),
    import('../bootstrap/exposure-policy.js'),
  ]);
  assertExposurePolicy(process.env);
  await registerRoutes();
  assert.equal(
    app.get('trust proxy'),
    process.env.STUDIO_TRUSTED_REVERSE_PROXY === 'true' || process.env.CLOUDFLARED_ENABLED === 'true' ? 'loopback' : false,
    'only an explicit reverse-proxy declaration may trust forwarding headers',
  );
  const server: Server = await new Promise(resolve => {
    const listener = app.listen(0, process.env.HOST || '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const business = await fetch(`${base}/api/v1/workunits`);
    assert.equal(business.status, 401, 'anonymous business read must be rejected');
    assert.deepEqual(await business.json(), {
      error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
    });

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200, 'liveness must remain public');
    if (process.env.HOST === '0.0.0.0' && process.env.NODE_ENV === 'development') {
      const apiHealth = await fetch(`${base}/api/v1/health`);
      // unready 与否取决于 getStatus 的 5s race（本机慢机超时 500、CI 快机完成 200），
      // 具体码值不可断言；这里验证的是路由语义——Lurk Wall 不改写该路由、响应形状固定。
      assert.ok([200, 500, 503].includes(apiHealth.status), `versioned health must keep its own semantics, got ${apiHealth.status}`);
      assert.ok(
        ['healthy', 'degraded', 'error'].includes((await apiHealth.json()).status),
        'versioned health must bypass Lurk Wall',
      );
    }

    const status = await fetch(`${base}/api/v1/auth/status`);
    assert.equal(status.status, 200, 'auth status must remain public');

    const login = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(login.status, 400, 'login must reach its own validation');

    const guest = await fetch(`${base}/api/v1/auth/guest-session`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(guest.status, 200, 'guest session must remain available');

    const webhook = await fetch(`${base}/api/v1/deploy/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(webhook.status, 503, 'webhook must reach its own configuration check');

    const discord = await fetch(`${base}/api/v1/discord/interactions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(discord.status, 500, 'Discord must reach its own signature configuration check');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

main().then(() => {
  rmSync(dataDir, { recursive: true, force: true });
  console.log('OK');
}).catch(error => {
  rmSync(dataDir, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
