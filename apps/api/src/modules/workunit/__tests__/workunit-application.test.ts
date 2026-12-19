import { describe, expect, it, vi } from 'vitest';
import {
  getWorkUnitTreeTokens,
  listClaimableWorkUnits,
  validatePlanConfirmation,
  WorkUnitApplicationError,
} from '../workunit-application.js';
import { validWorkUnit } from './route-fixtures.js';

const fileStore = {
  getIndex: vi.fn(),
  querySummaries: async () => ({ items: await fileStore.getIndex(), total: 1 }),
} as any;

describe('WorkUnit application use cases（ARCH-06）', () => {
  it('领域错误只携带 code/message，不携带 HTTP status', () => {
    const error = new WorkUnitApplicationError('NOT_FOUND', 'missing');

    expect(error).toMatchObject({ code: 'NOT_FOUND', message: 'missing' });
    expect(error).not.toHaveProperty('status');
  });

  it('list 只在页内含 unassigned 时读取依赖索引并派生 claimable', async () => {
    const ready = validWorkUnit({ id: 'ready', status: 'unassigned' });
    const active = validWorkUnit({ id: 'active', status: 'active' });
    fileStore.getIndex.mockResolvedValue([{ id: 'ready', status: 'unassigned' }]);

    const result = await listClaimableWorkUnits(
      { page: 1, limit: 20 },
      { service: { list: vi.fn().mockResolvedValue({ data: [ready, active], total: 2 }) } as any, fileStore, workUnitStore: fileStore },
    );

    expect(result.data.map(wu => [wu.id, wu.claimable])).toEqual([['ready', true], ['active', false]]);
    expect(fileStore.getIndex).toHaveBeenCalledTimes(1);

    fileStore.getIndex.mockClear();
    await listClaimableWorkUnits({}, {
      service: { list: vi.fn().mockResolvedValue({ data: [active], total: 1 }) } as any,
      fileStore,
      workUnitStore: fileStore,
    });
    expect(fileStore.getIndex).not.toHaveBeenCalled();
  });

  it('tree-token 使用 collab.rootId，并对 read port 结果做契约校验', async () => {
    const aggregateTreeTokens = vi.fn().mockResolvedValue({ rootId: 'root', nodes: [], rootTotal: 0, budgetRemaining: 10 });
    const result = await getWorkUnitTreeTokens('child', {
      service: { getById: vi.fn().mockResolvedValue(validWorkUnit({ id: 'child', metadata: JSON.stringify({ collab: { rootId: 'root' } }) })) } as any,
      fileStore,
      read: { aggregateTreeTokens },
    });

    expect(aggregateTreeTokens).toHaveBeenCalledWith('root', fileStore);
    expect(result.rootId).toBe('root');
  });

  it('plan 确认经 review 窄端口校验腿归属，PMO 腿错误转 ConfirmPayloadError', async () => {
    const { ConfirmPayloadError } = await import('../confirm-payload.js');
    const legError = new Error('未知腿');
    const review = {
      validatePlanConfirm: vi.fn().mockRejectedValue(legError),
      isPlanTaskLegError: vi.fn().mockReturnValue(true),
    };
    await expect(validatePlanConfirmation(validWorkUnit(), [{ title: 't', ac: [], blockedBy: [], leg: 'x' }], {
      review: review as any,
    })).rejects.toBeInstanceOf(ConfirmPayloadError);
    expect(review.validatePlanConfirm).toHaveBeenCalledOnce();
  });
});
