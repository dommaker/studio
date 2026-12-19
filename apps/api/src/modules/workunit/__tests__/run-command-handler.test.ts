import { describe, expect, it, vi } from 'vitest';
import { getRunCommandHandler, RunCommandHandler } from '../run-command-handler.js';

describe('RunCommandHandler', () => {
  it('同一物理 Store 的所有兼容门面共享一个命令队列', () => {
    const store = {} as never;
    expect(getRunCommandHandler(store)).toBe(getRunCommandHandler(store));
  });

  it('同进程命令按提交顺序串行执行', async () => {
    const handler = new RunCommandHandler({} as never);
    const calls: string[] = [];
    let releaseFirst!: () => void;
    const firstCanFinish = new Promise<void>(resolve => { releaseFirst = resolve; });

    const first = handler.execute({
      type: 'transition',
      runId: 'wu-1',
      commit: async () => {
        calls.push('first:start');
        await firstCanFinish;
        calls.push('first:end');
        return 'first-result';
      },
    });
    const second = handler.execute({
      type: 'effect',
      runId: 'wu-1',
      commit: () => {
        calls.push('second');
        return 'second-result';
      },
    });

    await vi.waitFor(() => expect(calls).toEqual(['first:start']));
    releaseFirst();
    await expect(first).resolves.toBe('first-result');
    await expect(second).resolves.toBe('second-result');
    expect(calls).toEqual(['first:start', 'first:end', 'second']);
  });

  it('命令失败后继续执行后续提交', async () => {
    const handler = new RunCommandHandler({} as never);

    const failed = handler.execute({
      type: 'transition',
      runId: 'wu-1',
      commit: () => { throw new Error('commit failed'); },
    });
    const next = handler.execute({
      type: 'effect',
      runId: 'wu-1',
      commit: () => 'committed',
    });

    await expect(failed).rejects.toThrow('commit failed');
    await expect(next).resolves.toBe('committed');
  });
});
