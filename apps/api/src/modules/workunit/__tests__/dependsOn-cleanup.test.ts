/**
 * AC: ac-dependson-cleanup（行为契约：CreateWorkUnitInput / REST body / WorkUnitData 均无 dependsOn）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkUnitBodySchema, updateWorkUnitBodySchema } from '@dommaker/studio-contract';
import { initStore, resetStoreForTesting } from '../../../core/store.js';
import { WorkUnitService } from '../workunit-review.js';

describe('dependsOn cleanup verification', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depends-on-cleanup-'));
    initStore(tmpDir);
  });

  afterEach(() => {
    resetStoreForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('REST 建单/更新契约与持久化 WorkUnitData 均不接收或输出 dependsOn', async () => {
    const parsed = createWorkUnitBodySchema.parse({ scope: '无 dependsOn', dependsOn: ['other'] });
    expect(parsed).not.toHaveProperty('dependsOn');
    expect(updateWorkUnitBodySchema.parse({ dependsOn: ['other'] })).toEqual({});

    const service = new WorkUnitService();
    const wu = await service.create({ scope: '无 dependsOn', status: 'unassigned' });
    expect(wu).not.toHaveProperty('dependsOn');
    expect((await service.update(wu.id, { scope: '改名' }))).not.toHaveProperty('dependsOn');
  });
});
