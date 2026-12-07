import { describe, expect, it, vi } from 'vitest';
import type { RetrievalEvalReport } from '../../retrieval-eval/index.js';
import { RetrievalEvalScheduler } from '../retrieval-eval-scheduler.js';

describe('RetrievalEvalScheduler', () => {
  it('checks candidates before calling the existing runner without forcing a rerun', async () => {
    const calls: string[] = [];
    const report = { runId: 'run-1', status: 'succeeded' } as RetrievalEvalReport;
    const runEval = vi.fn(async () => {
      calls.push('run');
      return report;
    });
    const scheduler = new RetrievalEvalScheduler({
      rootDir: 'test-root',
      runEval,
      beforeRun: async () => { calls.push('check'); },
    });

    await expect(scheduler.run()).resolves.toBe(report);

    expect(calls).toEqual(['check', 'run']);
    expect(runEval).toHaveBeenCalledWith({ rootDir: 'test-root' });
    expect(runEval.mock.calls[0][0]).not.toHaveProperty('force');
  });

  it('continues the existing eval when candidate generation fails', async () => {
    const report = { runId: 'run-existing', status: 'succeeded' } as RetrievalEvalReport;
    const runEval = vi.fn(async () => report);
    const scheduler = new RetrievalEvalScheduler({
      runEval,
      beforeRun: async () => { throw new Error('fictional candidate failure'); },
    });

    await expect(scheduler.run()).resolves.toBe(report);

    expect(runEval).toHaveBeenCalledTimes(1);
  });

  it('waits seven days without catching up on start and stops future runs', async () => {
    vi.useFakeTimers();
    try {
      const report = { runId: 'run-1', status: 'succeeded' } as RetrievalEvalReport;
      const runEval = vi.fn(async () => report);
      const scheduler = new RetrievalEvalScheduler({ runEval });

      scheduler.start();
      expect(runEval).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000 - 1);
      expect(runEval).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(runEval).toHaveBeenCalledTimes(1);

      scheduler.stop();
      await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000);
      expect(runEval).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
