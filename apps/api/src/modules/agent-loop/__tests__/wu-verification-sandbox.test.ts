import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runWuVerification } from '../wu-verification.js';

const hasLinuxSandbox = process.platform === 'linux' && process.getuid?.() === 0;

function writeExecutable(file: string, source: string): void {
  fs.writeFileSync(file, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
}

describe('WU verification Linux sandbox', () => {
  let root: string;
  let worktree: string;
  let previousWorktreesDir: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-verification-sandbox-'));
    worktree = path.join(root, 'worktrees', 'wu-real');
    fs.mkdirSync(path.join(worktree, 'node_modules', '.bin'), { recursive: true });
    previousWorktreesDir = process.env.WORKTREES_DIR;
    process.env.WORKTREES_DIR = path.join(root, 'worktrees');
  });

  afterEach(() => {
    if (previousWorktreesDir === undefined) delete process.env.WORKTREES_DIR;
    else process.env.WORKTREES_DIR = previousWorktreesDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(!hasLinuxSandbox)('runs real pnpm test/typecheck/lint as a low-privilege identity with unchanged evidence', async () => {
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({
      scripts: { test: 'ignored', typecheck: 'ignored', lint: 'ignored' },
    }));
    for (const [binary, marker] of [['vitest', 'test'], ['tsc', 'typecheck'], ['eslint', 'lint']] as const) {
      writeExecutable(path.join(worktree, 'node_modules', '.bin', binary), `
        const fs = require('fs');
        if (process.getuid() !== 65534) throw new Error('unexpected uid ' + process.getuid());
        if (process.env.STUDIO_AGENT_TOKEN) throw new Error('Agent identity leaked');
        fs.writeFileSync(${JSON.stringify(marker)} + '-ran', process.pid.toString());
      `);
    }

    const result = await runWuVerification({ id: 'real' }, {}, worktree);

    expect(result).toEqual({ ran: ['test', 'typecheck', 'lint'], source: 'convention' });
    for (const marker of ['test-ran', 'typecheck-ran', 'lint-ran']) {
      expect(fs.existsSync(path.join(worktree, marker))).toBe(true);
    }
  }, 20_000);

  it.skipIf(!hasLinuxSandbox)('denies project code host writes, private reads and network access with diagnostics', async () => {
    const outsideMarker = path.join(root, 'outside-marker');
    const secret = path.join(root, 'operator-secret');
    const secretValue = 'fake-private-value-for-sandbox-test';
    fs.writeFileSync(secret, secretValue, { mode: 0o600 });
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ scripts: { test: 'ignored' } }));
    let networkHits = 0;
    const server = http.createServer((_req, res) => { networkHits += 1; res.end('denied'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      writeExecutable(path.join(worktree, 'node_modules', '.bin', 'vitest'), `
        const fs = require('fs');
        const net = require('net');
        let escaped = false;
        let leaked = false;
        try { fs.writeFileSync(${JSON.stringify(outsideMarker)}, 'bad'); escaped = true; } catch {}
        try { leaked = fs.readFileSync(${JSON.stringify(secret)}, 'utf8').includes(${JSON.stringify(secretValue)}); } catch {}
        console.error('PROBE=' + JSON.stringify({ uid: process.getuid(), escaped, leaked, token: Boolean(process.env.STUDIO_AGENT_TOKEN) }));
        const socket = net.connect(${port}, '127.0.0.1');
        const timer = setTimeout(() => { socket.destroy(); console.error('NETWORK=denied-timeout'); process.exit(1); }, 500);
        socket.on('connect', () => { clearTimeout(timer); console.error('NETWORK=connected'); socket.destroy(); process.exit(2); });
        socket.on('error', error => { clearTimeout(timer); console.error('NETWORK=denied-' + error.code); process.exit(1); });
      `);

      const result = await runWuVerification({ id: 'real' }, {}, worktree);

      expect(result.ran).toEqual([]);
      expect(result.failure?.command).toBe('test');
      expect(result.failure?.tail).toContain('"uid":65534');
      expect(result.failure?.tail).toContain('"escaped":false');
      expect(result.failure?.tail).toContain('"leaked":false');
      expect(result.failure?.tail).toContain('"token":false');
      expect(result.failure?.tail).toContain('NETWORK=denied-');
      expect(result.failure?.tail).not.toContain(secretValue);
      expect(fs.existsSync(outsideMarker)).toBe(false);
      expect(networkHits).toBe(0);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 20_000);
});
