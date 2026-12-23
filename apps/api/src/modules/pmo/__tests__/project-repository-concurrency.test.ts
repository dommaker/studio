import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const repositoryModule = path.join(repoRoot, 'apps/api/src/modules/pmo/project-repository.ts');

let studioHome: string;
let previousStudioHome: string | undefined;
let previousDataDir: string | undefined;
let projectRepository: typeof import('../project-repository.js').projectRepository;

beforeAll(async () => {
  previousStudioHome = process.env.STUDIO_HOME;
  previousDataDir = process.env.STUDIO_DATA_DIR;
  studioHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-repository-'));
  process.env.STUDIO_HOME = studioHome;
  process.env.STUDIO_DATA_DIR = path.join(studioHome, 'data');
  ({ projectRepository } = await import('../project-repository.js'));
});

afterAll(() => {
  fs.rmSync(studioHome, { recursive: true, force: true });
  if (previousStudioHome === undefined) delete process.env.STUDIO_HOME;
  else process.env.STUDIO_HOME = previousStudioHome;
  if (previousDataDir === undefined) delete process.env.STUDIO_DATA_DIR;
  else process.env.STUDIO_DATA_DIR = previousDataDir;
});

function runWorker(worker: number, operation: string): Promise<Record<string, unknown>> {
  const outputPath = path.join(studioHome, `worker-${worker}.json`);
  const script = `
    void (async () => {
      const imported = await import(${JSON.stringify(repositoryModule)});
      const { projectRepository } = imported.default ?? imported;
      const result = await projectRepository.${operation};
      (await import('node:fs')).writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify(result));
      // 显式退出：tsx 子进程偶发残留句柄导致事件循环不排空（2026-12-23 实测 600s 超时挂起）
      process.exit(0);
    })().catch(error => { console.error(error); process.exit(1); });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, '-e', script], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        STUDIO_HOME: studioHome,
        STUDIO_DATA_DIR: path.join(studioHome, 'data'),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('exit', code => {
      if (code !== 0) {
        reject(new Error(`PMO worker ${worker} exited ${code}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(fs.readFileSync(outputPath, 'utf8')));
    });
  });
}

describe('projectRepository 跨进程并发（#702）', () => {
  // timeout 验证的是唯一性不是性能；本机全量套件负载下 6 个 tsx worker 冷启动 + import 链可超 30s（2026-12-18 pre-push 实测）。
  // CI 2 核 runner 全量负载下 6 进程锁串行更慢：120s 压线（#779 首轮 CI，末位 worker 差 1s），300s 仍被本地
  // --maxWorkers 2 全量负载 + CI 负载击穿（2026-12-19 实测），600s 是给负载噪声的余量而非性能预算。
  it('并发创建分配唯一 PMO 编号和 REQ 别名', { timeout: 600_000 }, async () => {
    const created = await Promise.all(Array.from({ length: 6 }, (_, worker) =>
      runWorker(worker, `create({ title: '并发项目 ${worker}' })`)));

    expect(new Set(created.map(project => project.pmoNumber)).size).toBe(created.length);
    expect(new Set(created.map(project => project.reqAlias)).size).toBe(created.length);
    expect(await projectRepository.list({ limit: 20 })).toHaveLength(created.length);
  });

  it('并发更新同一项目的不同字段不互相覆盖', { timeout: 600_000 }, async () => {
    const project = await projectRepository.create({ title: '待并发更新' });
    const updates = [
      `title: '新标题'`,
      `description: '新描述'`,
      `requirement: '新需求'`,
      `priority: 'high'`,
      `progress: 40`,
      `requirementsDocId: 'REQ-DOC-1'`,
    ];

    await Promise.all(updates.map((update, worker) =>
      runWorker(worker, `update(${JSON.stringify(project.id)}, { ${update} })`)));

    expect(await projectRepository.get(project.id)).toMatchObject({
      title: '新标题',
      description: '新描述',
      requirement: '新需求',
      priority: 'high',
      progress: 40,
      requirementsDocId: 'REQ-DOC-1',
    });
  });
});
