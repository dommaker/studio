/**
 * knowledge-lifecycle — Lifecycle 能力实现（promote / demote）
 *
 * 自 knowledge-service.ts 整块抽出（#669 刀2，纯代码移动不改行为）：
 * KnowledgeService.promote / demote 的实现体。
 * 门面方法为薄封装。
 */

import type { MaturityLevel } from '@dommaker/harness';
import { publishKnowledgeEntryChanged } from './knowledge-singletons.js';
import type { KnowledgeServiceDeps } from './knowledge-types.js';
import { isProvenEligible } from './learning-metadata.js';

export async function promoteImpl(deps: KnowledgeServiceDeps, entryId: string): Promise<void> {
  const entry = deps.store.get(entryId);
  if (!entry) return;
  const next: Record<string, MaturityLevel> = { draft: 'verified', verified: 'proven' };
  const target = next[entry.maturity];
  // #715：draft 可先经人审成为 verified；proven 必须另有成功验证与交付结果。
  if (target === 'proven' && !isProvenEligible(entry)) return;
  if (target) {
    deps.store.update(entryId, {
      maturity: target,
      // draft 的 low_quality 是机器待审标记；人审通过后不得继续阻断浏览与注入。
      ...(target === 'verified' && (entry.tags ?? []).includes('low_quality')
        ? { tags: (entry.tags ?? []).filter(tag => tag !== 'low_quality') }
        : {}),
    });
    publishKnowledgeEntryChanged('promoted', { entryId, entryType: entry.type, title: entry.title });
  }
}

/**
 * 审核闭环 reject 语义：draft → archived（保留追溯，decay/lint 不再管它，永不注入）。
 * 与 promote 对称；仅 draft 可 demote（verified/proven 的降级走 decay）。
 */
export async function demoteImpl(deps: KnowledgeServiceDeps, entryId: string): Promise<void> {
  const entry = deps.store.get(entryId);
  if (!entry) return;
  const prev: Record<string, MaturityLevel> = { draft: 'archived' };
  const target = prev[entry.maturity];
  if (target) {
    deps.store.update(entryId, { maturity: target });
    publishKnowledgeEntryChanged('demoted', { entryId, entryType: entry.type, title: entry.title });
  }
}
