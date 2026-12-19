/**
 * Vitest global setup — starts API server for E2E tests
 *
 * Spawns tsx apps/api/src/index.ts on port 13001,
 * waits for TCP readiness, then kills the process group on teardown.
 *
 * NOTE: 不要恢复 npx 包装层 —— npx→npm exec→sh→tsx→node 链不转发信号，
 * teardown 的信号到不了真正的 server 进程，会导致孤儿进程持有继承的
 * stdout/stderr 管道写端，vitest 主进程拿不到 EOF 而 close 超时。
 */

import { spawn, type ChildProcess } from 'child_process';
import { createConnection } from 'net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const API_PORT = Number(process.env.TEST_PORT || process.env.PORT || 13001);
const STARTUP_TIMEOUT = 60000;
// 自起实例的归属标记：区分「本测试自己起的 server」与「外部实例（如 pnpm dev）占着同一端口」。
// 只认本文件写下的标记，避免静默复用外部实例（数据根/配置不同 → 假绿或假红）。
const OWNER_MARKER = path.join(os.tmpdir(), `studio-e2e-server-${API_PORT}.json`);

let serverProcess: ChildProcess | null = null;
let ownsServer = false;

type ServerOwner = { pid: number; port: number; dataRoot: string };

function readServerOwner(): ServerOwner | null {
  try {
    const owner = JSON.parse(fs.readFileSync(OWNER_MARKER, 'utf8')) as ServerOwner;
    if (typeof owner.pid !== 'number' || owner.port !== API_PORT) return null;
    if (!owner.dataRoot || !path.basename(owner.dataRoot).startsWith('studio-e2e-data-')) return null;
    process.kill(owner.pid, 0); // 进程不在 → 视为陈旧标记
    return owner;
  } catch {
    return null;
  }
}

function writeServerOwner(pid: number, dataRoot: string): void {
  try {
    fs.writeFileSync(OWNER_MARKER, JSON.stringify({ pid, port: API_PORT, dataRoot }), 'utf8');
  } catch {
    // 标记写不了不阻断测试，只影响复用判定
  }
}

function removeServerOwner(): void {
  try {
    fs.rmSync(OWNER_MARKER, { force: true });
  } catch {
    // 退出期不抛
  }
}

async function waitForPort(port: number, timeout: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection(port, '127.0.0.1');
        socket.on('connect', () => {
          socket.destroy();
          resolve();
        });
        socket.on('error', reject);
        socket.setTimeout(1000, () => {
          socket.destroy();
          reject(new Error('timeout'));
        });
      });
      // Connected successfully — give server a moment to fully init
      await new Promise((r) => setTimeout(r, 1000));
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`API server on port ${port} did not start within ${timeout}ms`);
}

// Use in-process guard so multiple workspace projects don't double-start
let isSetupCalled = false;

async function portInUse(port: number): Promise<boolean> {
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(port, '127.0.0.1');
      socket.on('connect', () => { socket.destroy(); resolve(); });
      socket.on('error', reject);
      socket.setTimeout(500, () => { socket.destroy(); reject(new Error('timeout')); });
    });
    return true;
  } catch {
    return false;
  }
}

export async function setup() {
  // Singleton: only first caller starts
  if (isSetupCalled) return;

  if (process.env.SKIP_E2E_SERVER === 'true') return;

  // 端口已占用：只有「本测试 globalSetup 自己起的」才复用。
  // 外部实例（如 pnpm dev 的 13001）数据根与 auth 配置都不同，复用会让结果依赖外部状态。
  if (await portInUse(API_PORT)) {
    const owner = readServerOwner();
    if (owner) {
      isSetupCalled = true;
      console.log(`[globalSetup] reusing test API server on port ${API_PORT} (pid ${owner.pid}, data ${owner.dataRoot})`);
      return;
    }
    throw new Error(
      `Port ${API_PORT} is occupied by an external instance (not started by this test globalSetup). ` +
        `Refusing to reuse it — results would depend on that instance's data/config. ` +
        `Stop the process using port ${API_PORT}, or run tests on another port: TEST_PORT=13002 pnpm test`,
    );
  }

  isSetupCalled = true;

  console.log(`\n[globalSetup] Starting API server on port ${API_PORT}...`);

  // B1 测试数据隔离：e2e server 使用独立临时数据根，禁止写生产 ~/.studio/data
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-data-'));
  // 2026-08-26 /tmp 残留事故补漏：teardown 只杀 server 不删隔离根，e2e 每跑一次漏一个目录。
  // exit 钩子兜底（vitest 主进程退出时必跑；kill -9 场景由 setup-isolated-data 的 sweep 收敛）。
  process.on('exit', () => {
    if (ownsServer) removeServerOwner();
    try {
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    } catch {
      // 退出期不抛
    }
  });

  serverProcess = spawn(
    // 方案 B：直接 spawn tsx，去掉 npx 包装层（npx→npm exec→sh 链不转发信号）
    path.resolve(process.cwd(), 'node_modules/.bin/tsx'),
    ['apps/api/src/index.ts'],
    {
      env: {
        ...process.env,
        PORT: String(API_PORT),
        // 覆盖 .env 中的 production 配置，确保测试 server auth bypass
        STUDIO_AUTH: 'none',
        NODE_ENV: 'test',
        STUDIO_HOME: isolatedRoot,
        STUDIO_DATA_DIR: path.join(isolatedRoot, 'data'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      // 方案 A：独立进程组，teardown 用负 pid 杀整组，信号直达真正的 server 进程
      detached: true,
    },
  );

  serverProcess.stdout?.on('data', (data: Buffer) => {
    process.stdout.write(`[api] ${data}`);
  });
  serverProcess.stderr?.on('data', (data: Buffer) => {
    process.stderr.write(`[api:err] ${data}`);
  });

  if (serverProcess.pid) {
    ownsServer = true;
    writeServerOwner(serverProcess.pid, isolatedRoot);
  }

  serverProcess.on('exit', (code) => {
    if (code !== null && code !== 0) {
      console.error(`[globalSetup] API server exited with code ${code}`);
    }
  });

  try {
    await waitForPort(API_PORT, STARTUP_TIMEOUT);
    console.log(`[globalSetup] API server ready on port ${API_PORT}`);
  } catch (err) {
    console.error('[globalSetup] Failed to start API server:', err);
    if (serverProcess) {
      killProcessGroup(serverProcess.pid, 'SIGKILL');
      serverProcess = null;
    }
    if (ownsServer) {
      ownsServer = false;
      removeServerOwner();
    }
    // Don't throw — let tests run (they'll skip/fail if no server)
  }
}

// 方案 A：向整个进程组发信号（detached: true 后子进程是组长，
// 负 pid = 组杀），绕过任何不转发信号的中间包装层。
function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // 进程组已不存在
  }
}

function waitForExit(child: ChildProcess, timeout: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), timeout);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

let isTeardownCalled = false;

export async function teardown() {
  // Singleton teardown
  if (isTeardownCalled) return;
  isTeardownCalled = true;

  if (serverProcess) {
    console.log('\n[globalSetup] Stopping API server...');
    killProcessGroup(serverProcess.pid, 'SIGTERM');
    // server 自身有优雅关闭 + 5s 兜底，7s 内必然退出
    await waitForExit(serverProcess, 7000);
    killProcessGroup(serverProcess.pid, 'SIGKILL');
    // 主动销毁继承的管道流，确保父进程读到 EOF、句柄释放
    serverProcess.stdout?.destroy();
    serverProcess.stderr?.destroy();
    serverProcess = null;
  }
  if (ownsServer) {
    ownsServer = false;
    removeServerOwner();
  }
}
