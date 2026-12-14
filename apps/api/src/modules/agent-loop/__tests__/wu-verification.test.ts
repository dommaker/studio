/**
 * wu-verification 单测：固定检查模板 + WU cwd provenance + 执行语义。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { mockExecFile, mockExecSh, mockPrepareVerificationSandbox, mockDispose } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockExecSh: vi.fn(),
  mockPrepareVerificationSandbox: vi.fn(),
  mockDispose: vi.fn(),
}));
vi.mock('@dommaker/studio-shared/node', async importOriginal => ({
  ...await importOriginal<typeof import('@dommaker/studio-shared/node')>(),
  execFile: mockExecFile,
  execSh: mockExecSh,
  prepareVerificationSandbox: mockPrepareVerificationSandbox,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  extractExecOutputTail,
  resolveVerifyCommands,
  runWuVerification,
  VERIFY_FAIL_TAIL_CHARS,
} from '../wu-verification.js';
import type { WorkUnitData } from '../../workunit/workunit-crud.js';
import type { WorkUnitMetadata } from '../../workunit/workunit.types.js';

const wu = () => ({ id: 'wu-1' }) as WorkUnitData;

let tmpDir: string;
let previousWorktreesDir: string | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  previousWorktreesDir = process.env.WORKTREES_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-verify-'));
  process.env.WORKTREES_DIR = tmpDir;
  mockPrepareVerificationSandbox.mockImplementation(async (opts: { command: string; env: NodeJS.ProcessEnv }) => ({
    command: opts.command,
    env: opts.env,
    dispose: mockDispose,
  }));
  mockExecSh.mockResolvedValue({ stdout: '', stderr: '' });
});
afterEach(() => {
  if (previousWorktreesDir === undefined) delete process.env.WORKTREES_DIR;
  else process.env.WORKTREES_DIR = previousWorktreesDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writePkg(scripts: Record<string, string>, opts: { pnpmLock?: boolean } = {}, dir = tmpDir) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
  if (opts.pnpmLock) fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
}

function createWorktree(): string {
  const dir = path.join(tmpDir, 'wu-wu-1');
  fs.mkdirSync(dir);
  return dir;
}

describe('extractExecOutputTail', () => {
  it('拼接 stderr/stdout/message 并从尾部截断', () => {
    const tail = extractExecOutputTail({ stderr: 'e1', stdout: 'o1', message: 'm1' }, 100);
    expect(tail).toBe('e1\no1\nm1');
    const long = extractExecOutputTail({ message: 'x'.repeat(5000) }, VERIFY_FAIL_TAIL_CHARS);
    expect(long.length).toBe(VERIFY_FAIL_TAIL_CHARS);
  });

  it('非对象错误按字符串处理；空字段跳过', () => {
    expect(extractExecOutputTail('boom', 100)).toBe('boom');
    expect(extractExecOutputTail({ stderr: '', message: 'm' }, 100)).toBe('m');
  });
});

describe('resolveVerifyCommands', () => {
  it('metadata/workspace 自定义命令不能改变服务端检查模板', async () => {
    writePkg({ test: 't' });
    const r = await resolveVerifyCommands(wu(), { verifyCommands: ['custom-command'] }, tmpDir);
    expect(r).toEqual({ commands: ['test'], source: 'convention' });
  });

  it('约定：按 scripts 存在性依次取 test/typecheck/lint，lockfile 不改变模板', async () => {
    writePkg({ typecheck: 'tsc', test: 't', lint: 'l' }, { pnpmLock: true });
    const r = await resolveVerifyCommands(wu(), {}, tmpDir);
    expect(r).toEqual({ commands: ['test', 'typecheck', 'lint'], source: 'convention' });
  });

  it('约定：无 scripts / 无 package.json / 坏 JSON → 空数组', async () => {
    writePkg({ build: 'b' });
    expect((await resolveVerifyCommands(wu(), {}, tmpDir)).commands).toEqual([]);
    expect((await resolveVerifyCommands(wu(), {}, path.join(tmpDir, 'nope'))).commands).toEqual([]);
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{broken');
    expect((await resolveVerifyCommands(wu(), {}, tmpDir)).commands).toEqual([]);
  });
});

describe('runWuVerification', () => {
  it('恶意 package script 只启用检查，不进入固定沙箱命令', async () => {
    const worktree = createWorktree();
    writePkg({ test: 'host-side-effect-must-not-run --from-package-script' }, {}, worktree);

    await runWuVerification(wu(), {}, worktree);

    expect(mockPrepareVerificationSandbox).toHaveBeenCalledWith(expect.objectContaining({ command: 'pnpm exec vitest run' }));
    expect(JSON.stringify(mockPrepareVerificationSandbox.mock.calls)).not.toContain('host-side-effect-must-not-run');
    expect(mockExecSh).toHaveBeenCalledTimes(1);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('伪造 worktree 在 spawn 前拒绝', async () => {
    await expect(runWuVerification(wu(), { verifyCommands: ['custom-command'] }, tmpDir))
      .rejects.toThrow(/worktree/);
    expect(mockPrepareVerificationSandbox).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockExecSh).not.toHaveBeenCalled();
  });

  it('合法 worktree 全绿，三个固定模板均在沙箱运行并恢复权限', async () => {
    const worktree = createWorktree();
    writePkg({ test: 't', typecheck: 'tsc', lint: 'l' }, {}, worktree);

    const r = await runWuVerification(wu(), { verifyCommands: ['custom-command'] }, worktree);

    expect(r).toEqual({ ran: ['test', 'typecheck', 'lint'], source: 'convention' });
    expect(mockPrepareVerificationSandbox.mock.calls.map(call => call[0].command)).toEqual([
      'pnpm exec vitest run',
      'pnpm exec tsc --noEmit',
      'pnpm exec eslint .',
    ]);
    expect(mockExecSh.mock.calls[0][1].cwd).toMatch(/^\/proc\/\d+\/fd\/\d+$/);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockDispose).toHaveBeenCalledTimes(3);
  });

  it('篡改项目 scripts 与 Agent metadata 仍不能注入自定义命令、cwd 或 env', async () => {
    const worktree = createWorktree();
    writePkg({ test: 'custom-command --injected', custom: 'custom-command' }, {}, worktree);

    const r = await runWuVerification(wu(), {
      verifyCommands: ['custom-command'],
      cwd: '/tmp',
      env: { INJECTED: '1' },
    } as WorkUnitMetadata, worktree);

    expect(r).toEqual({ ran: ['test'], source: 'convention' });
    expect(mockPrepareVerificationSandbox).toHaveBeenCalledTimes(1);
    expect(mockPrepareVerificationSandbox.mock.calls[0][0].command).toBe('pnpm exec vitest run');
    expect(mockPrepareVerificationSandbox.mock.calls[0][0].env).not.toHaveProperty('INJECTED');
    expect(mockExecSh).toHaveBeenCalledWith('pnpm exec vitest run', expect.objectContaining({
      cwd: expect.stringMatching(/^\/proc\/\d+\/fd\/\d+$/),
      inheritProcessEnv: false,
    }));
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('任一失败即短路：ran 只含已通过项，failure 带检查名与输出尾部', async () => {
    const worktree = createWorktree();
    writePkg({ test: 't', typecheck: 'tsc', lint: 'l' }, {}, worktree);
    mockExecSh
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockRejectedValueOnce({ stderr: 'assert failed', message: 'exit 1' });

    const r = await runWuVerification(wu(), {}, worktree);

    expect(r.ran).toEqual(['test']);
    expect(r.failure?.command).toBe('typecheck');
    expect(r.failure?.tail).toContain('assert failed');
    expect(mockExecSh).toHaveBeenCalledTimes(2);
    expect(mockDispose).toHaveBeenCalledTimes(2);
  });

  it('无命令可跑 → ran 空、无 failure（跳过验证维持现状）', async () => {
    const worktree = createWorktree();
    const r = await runWuVerification(wu(), {}, worktree);
    expect(r).toEqual({ ran: [], source: 'convention' });
    expect(mockPrepareVerificationSandbox).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockExecSh).not.toHaveBeenCalled();
  });

  it('合并后验证可使用服务端合并场景 cwd', async () => {
    writePkg({ test: 't' });
    const r = await runWuVerification(wu(), {}, tmpDir, { cwdProvenance: 'merge-target' });
    expect(r.ran).toEqual(['test']);
    expect(mockPrepareVerificationSandbox).toHaveBeenCalledTimes(1);
    expect(mockExecSh).toHaveBeenCalledTimes(1);
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});

/** #650：验证证据落盘（no_completion_without_verification 的证据源） */
describe('runWuVerification 证据落盘（#650）', () => {
  const evidenceDirOf = (dir: string) => path.join(dir, '.harness', 'evidence');
  const evidenceFiles = (dir: string) => {
    const d = evidenceDirOf(dir);
    return fs.existsSync(d) ? fs.readdirSync(d) : [];
  };

  it('全绿 → 每个检查各落一条 studio-wu passed JSON', async () => {
    const worktree = createWorktree();
    writePkg({ test: 't', typecheck: 'tsc', lint: 'l' }, {}, worktree);
    mockExecSh.mockResolvedValue({ stdout: 'all-green-output', stderr: '' });

    const r = await runWuVerification(wu(), {}, worktree);

    expect(r).toEqual({ ran: ['test', 'typecheck', 'lint'], source: 'convention' });
    const files = evidenceFiles(worktree).filter(f => f.startsWith('test-') && f.endsWith('.json'));
    expect(files).toHaveLength(3);
    const records = files.map(file => JSON.parse(fs.readFileSync(path.join(evidenceDirOf(worktree), file), 'utf-8')));
    expect(records.map(record => record.invocation.resolvedCommand).sort()).toEqual([
      'pnpm exec vitest run',
      'pnpm exec tsc --noEmit',
      'pnpm exec eslint .',
    ].sort());
    for (const record of records) {
      expect(record.outcome).toEqual({ status: 'passed', exitCode: 0 });
      expect(record.executionPath).toBe('studio-wu');
    }
  });

  it('任一检查失败 → 已通过项保留成功记录，失败项只落 failed/ 诊断', async () => {
    const worktree = createWorktree();
    writePkg({ test: 't', typecheck: 'tsc', lint: 'l' }, {}, worktree);
    mockExecSh
      .mockResolvedValueOnce({ stdout: 'ok', stderr: '' })
      .mockRejectedValueOnce({ stderr: 'assert failed', message: 'exit 1' });

    const r = await runWuVerification(wu(), {}, worktree);

    expect(r.failure?.command).toBe('typecheck');
    const records = evidenceFiles(worktree).filter(f => f.startsWith('test-') && f.endsWith('.json'));
    expect(records).toHaveLength(1);
    const record = JSON.parse(fs.readFileSync(path.join(evidenceDirOf(worktree), records[0]), 'utf-8'));
    expect(record.invocation.resolvedCommand).toBe('pnpm exec vitest run');
    const failedDir = path.join(evidenceDirOf(worktree), 'failed');
    const diagnostics = fs.readdirSync(failedDir).filter(f => f.startsWith('failed-') && f.endsWith('.log'));
    expect(diagnostics).toHaveLength(1);
    const diagnostic = fs.readFileSync(path.join(failedDir, diagnostics[0]), 'utf-8');
    expect(diagnostic).toContain('command: pnpm exec tsc --noEmit');
    expect(diagnostic).toContain('assert failed');
  });

  it('无命令可跑 → 不建证据目录', async () => {
    const worktree = createWorktree();
    const r = await runWuVerification(wu(), {}, worktree);
    expect(r).toEqual({ ran: [], source: 'convention' });
    expect(fs.existsSync(evidenceDirOf(worktree))).toBe(false);
  });

  it('合并场景 → 证据落在合并目标目录', async () => {
    writePkg({ test: 't' });
    mockExecSh.mockResolvedValue({ stdout: 'merged-verify-out', stderr: '' });

    const r = await runWuVerification(wu(), {}, tmpDir, { cwdProvenance: 'merge-target' });

    expect(r.ran).toEqual(['test']);
    expect(evidenceFiles(tmpDir)).toHaveLength(1);
  });

  it('证据落盘失败不改变验证结论（best-effort）', async () => {
    const worktree = createWorktree();
    writePkg({ test: 't' }, {}, worktree);
    // .harness/evidence 被占成普通文件 → mkdir 必失败
    fs.mkdirSync(path.join(worktree, '.harness'));
    fs.writeFileSync(path.join(worktree, '.harness', 'evidence'), 'not-a-dir');

    const r = await runWuVerification(wu(), {}, worktree);

    expect(r).toEqual({ ran: ['test'], source: 'convention' });
  });
});
