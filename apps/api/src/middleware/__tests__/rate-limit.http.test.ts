import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { apiRateLimit } from '../rate-limit.js';

const servers: Server[] = [];

async function startLimitedServer(trustProxy: boolean | string): Promise<string> {
  const app = express();
  app.set('trust proxy', trustProxy);
  app.use(apiRateLimit);
  app.get('/limited', (_req, res) => res.json({ ok: true }));
  const server = await new Promise<Server>(resolve => {
    const listener = app.listen(0, '0.0.0.0', () => resolve(listener));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/limited`;
}

async function sendBatch(url: string, count: number, forwardedFor?: (index: number) => string): Promise<number> {
  let status = 0;
  for (let index = 0; index < count; index += 1) {
    const response = await fetch(url, {
      headers: forwardedFor ? { 'x-forwarded-for': forwardedFor(index) } : undefined,
    });
    status = response.status;
    await response.arrayBuffer();
  }
  return status;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

describe('API rate limit HTTP boundary', () => {
  it('ignores forged XFF on direct clients instead of skipping or rotating buckets', async () => {
    const url = await startLimitedServer(false);
    const localIp = Object.values(networkInterfaces()).flat()
      .find(entry => entry?.family === 'IPv4' && !entry.internal)?.address;
    expect(localIp, 'a non-loopback interface is required for the direct-client probe').toBeTruthy();
    const directUrl = url.replace('127.0.0.1', localIp!);

    const status = await sendBatch(directUrl, 121, index => `203.0.113.${index + 1}`);

    expect(status).toBe(429);
  }, 30_000);

  it('uses the real client bucket through an explicitly trusted loopback proxy', async () => {
    const url = await startLimitedServer('loopback');

    const limited = await sendBatch(url, 121, () => '198.51.100.10');
    const otherClient = await fetch(url, { headers: { 'x-forwarded-for': '198.51.100.11' } });

    expect(limited).toBe(429);
    expect(otherClient.status).toBe(200);
  }, 30_000);

  it('does not rate-limit direct loopback calls', async () => {
    const url = await startLimitedServer(false);

    expect(await sendBatch(url, 121)).toBe(200);
  }, 30_000);
});
