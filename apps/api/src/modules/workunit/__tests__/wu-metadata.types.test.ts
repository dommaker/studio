import { describe, expect, it } from 'vitest';
import { parseWuMetadata } from '../wu-metadata.js';

const legacyMetadata = parseWuMetadata(JSON.stringify({
  pmoProjectId: 'project-legacy',
  knowledgeExtractedAt: '2026-01-01T00:00:00.000Z',
}));

// @ts-expect-error pmoProjectId 仅是未知扩展数据，不再声明为 string 字段
const legacyPmoProjectId: string | undefined = legacyMetadata.pmoProjectId;
// @ts-expect-error knowledgeExtractedAt 仅是未知扩展数据，不再声明为 string 字段
const legacyKnowledgeExtractedAt: string | undefined = legacyMetadata.knowledgeExtractedAt;

describe('WorkUnitMetadata 旧磁盘字段', () => {
  it('读取时原样保留，但不恢复显式类型契约', () => {
    expect(legacyPmoProjectId).toBe('project-legacy');
    expect(legacyKnowledgeExtractedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(legacyMetadata).toEqual({
      pmoProjectId: 'project-legacy',
      knowledgeExtractedAt: '2026-01-01T00:00:00.000Z',
    });
  });
});
