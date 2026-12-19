import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { mockExecFile, mockExecSh, mockPrepareVerificationSandbox, mockDispose } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockExecSh: vi.fn(),
  mockPrepareVerificationSandbox: vi.fn(),
  mockDispose: vi.fn(),
}));
vi.mock('@dommaker/studio-shared/node', () => ({
  execFile: mockExecFile,
  execSh: mockExecSh,
  prepareVerificationSandbox: mockPrepareVerificationSandbox,
}));

import {
  assertTrustedWuWorktree,
  resolveHostPath,
  runHostCheck,
} from '../host-execution-policy.js';

describe('HostExecutionPolicy', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-policy-root-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'host-policy-outside-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('只接受 worktrees 根内与当前 WU 精确绑定的真实目录', () => {
    const valid = path.join(root, 'wu-current');
    fs.mkdirSync(valid);

    expect(assertTrustedWuWorktree('current', valid, root)).toBe(fs.realpathSync(valid));
    for (const candidate of [root, path.join(root, 'wu-other'), outside]) {
      expect(() => assertTrustedWuWorktree('current', candidate, root)).toThrow(/worktree/);
    }
  });

  it('符号链接越界按拒绝处理', () => {
    const link = path.join(root, 'wu-current');
    fs.symlinkSync(outside, link, 'dir');

    expect(() => assertTrustedWuWorktree('current', link, root)).toThrow(/worktree/);
  });

  it('Spec 文件检查限制在服务端项目根，包含符号链接目标', () => {
    fs.writeFileSync(path.join(root, 'ok.txt'), 'ok');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'not-public');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));

    expect(resolveHostPath(root, 'ok.txt')).toBe(path.join(fs.realpathSync(root), 'ok.txt'));
    expect(resolveHostPath(root, 'missing.txt')).toBe(path.join(fs.realpathSync(root), 'missing.txt'));
    expect(() => resolveHostPath(root, '../outside')).toThrow(/项目根/);
    expect(() => resolveHostPath(root, 'link.txt')).toThrow(/项目根/);
  });

  it('只在独立沙箱执行固定 argv，保留环境白名单与资源上限并恢复权限', async () => {
    mockPrepareVerificationSandbox.mockImplementation(async (opts: { command: string; env: NodeJS.ProcessEnv }) => ({
      command: `sandboxed:${opts.command}`,
      env: { ...opts.env, HOME: '/sandbox-home' },
      dispose: mockDispose,
    }));
    mockExecSh.mockResolvedValue({ stdout: '', stderr: '' });

    await runHostCheck('test', root);

    expect(mockPrepareVerificationSandbox).toHaveBeenCalledWith({
      command: 'pnpm exec vitest run',
      worktree: root,
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', CI: '1', NO_COLOR: '1' },
    });
    expect(mockExecSh).toHaveBeenCalledWith('sandboxed:pnpm exec vitest run', expect.objectContaining({
      cwd: root,
      timeoutMs: 600_000,
      maxBuffer: 1024 * 1024,
      killProcessGroup: true,
      inheritProcessEnv: false,
    }));
    expect(mockExecSh.mock.calls[0][1].env.HOME).toBe('/sandbox-home');
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockDispose).toHaveBeenCalledTimes(1);

    await expect(runHostCheck('custom-command' as never, root)).rejects.toThrow(/未登记/);
    expect(mockPrepareVerificationSandbox).toHaveBeenCalledTimes(1);
  });
});
