import { describe, expect, it } from 'vitest';
import { applyFilter } from '../persistence.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

function snapshot(id: string, status: string, type = 'task'): WorkUnitSnapshot {
  return {
    id, parentId: null, type, scope: id, assigneeId: null, status,
    failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
    projectPath: null, metadata: null, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', claimedAt: null, completedAt: null,
  };
}

describe('WorkUnitFilter', () => {
  const rows = [snapshot('wu-1', 'blocked'), snapshot('wu-2', 'in_review', 'bug'), snapshot('wu-3', 'done')];

  it('combines statuses as OR with the other fields as AND', () => {
    expect(applyFilter(rows, { statuses: ['blocked', 'in_review'], type: 'task' }).map(row => row.id)).toEqual(['wu-1']);
    expect(applyFilter(rows, { statuses: ['blocked', 'in_review'] }).map(row => row.id)).toEqual(['wu-1', 'wu-2']);
  });

  it('treats an empty statuses list as matching no rows', () => {
    expect(applyFilter(rows, { statuses: [] })).toEqual([]);
  });
});
