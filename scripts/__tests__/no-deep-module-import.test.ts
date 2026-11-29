/**
 * no-deep-module-import — 模块边界 eslint 规则单元测试（P2-c）
 * findDeepModuleImport 纯函数 + RuleTester 规则行为
 */
import { describe, it, expect } from 'vitest';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import rule, { findDeepModuleImport, findPersistenceUpstreamImport } from '../eslint-rules/no-deep-module-import.mjs';

const F = 'apps/api/src/modules/channels/channel.service.ts';
const P = 'apps/api/src/modules/agents/persistence.ts';
const WUP = 'apps/api/src/modules/workunit/persistence.ts';

describe('findDeepModuleImport', () => {
  it('跨模块深路径 → 违规', () => {
    expect(findDeepModuleImport(F, '../workunit/workunit.service.js'))
      .toEqual({ module: 'workunit', deepPath: 'workunit.service.js' });
    expect(findDeepModuleImport('apps/api/src/modules/channels/sub/x.ts', '../../agents/loop/agent-loop.js'))
      .toEqual({ module: 'agents', deepPath: 'loop/agent-loop.js' });
    expect(findDeepModuleImport('apps/api/src/bootstrap/services.ts', '../modules/pmo/routes.js'))
      .toEqual({ module: 'pmo', deepPath: 'routes.js' });
  });
  it('模块根 barrel / 模块内部 / 非模块路径 → 合法', () => {
    expect(findDeepModuleImport(F, '../workunit/index.js')).toBeNull();
    expect(findDeepModuleImport(F, '../workunit')).toBeNull(); // 目录形态解析到 index
    expect(findDeepModuleImport(F, './routing.js')).toBeNull(); // 模块内部
    expect(findDeepModuleImport('apps/api/src/modules/channels/sub/x.ts', '../sibling.js')).toBeNull();
    expect(findDeepModuleImport(F, '../../core/store.js')).toBeNull(); // core 不是模块
    expect(findDeepModuleImport(F, '@dommaker/studio-shared')).toBeNull(); // 包 import
    expect(findDeepModuleImport('apps/api/src/app.ts', './modules/agents/index.js')).toBeNull();
  });
  it('只有 core/store 可深引 persistence 叶文件', () => {
    expect(findDeepModuleImport('apps/api/src/core/store.ts', '../modules/agents/persistence.js')).toBeNull();
    expect(findDeepModuleImport('apps/api/src/bootstrap/services.ts', '../modules/agents/persistence.js'))
      .toEqual({ module: 'agents', deepPath: 'persistence.js' });
    expect(findDeepModuleImport('apps/api/src/core/store.ts', '../modules/agents/agent-profile.service.js'))
      .toEqual({ module: 'agents', deepPath: 'agent-profile.service.js' });
  });
});

describe('findPersistenceUpstreamImport', () => {
  it('persistence 禁止反引 service、barrel 或 core/store', () => {
    expect(findPersistenceUpstreamImport(P, './agent-profile.service.js')).toEqual({ upstream: 'service' });
    expect(findPersistenceUpstreamImport(WUP, './workunit-lifecycle.js')).toEqual({ upstream: 'service' });
    expect(findPersistenceUpstreamImport(WUP, './workunit-review.js')).toEqual({ upstream: 'service' });
    expect(findPersistenceUpstreamImport(P, './index.js')).toEqual({ upstream: 'barrel' });
    expect(findPersistenceUpstreamImport(P, '../../core/store.js')).toEqual({ upstream: 'core/store' });
    expect(findPersistenceUpstreamImport(P, '../channels/index.js')).toEqual({ upstream: 'barrel' });
  });
  it('persistence 可引纯类型、私有 helper 和共享 file-io；普通文件不受此禁则', () => {
    expect(findPersistenceUpstreamImport(P, './persistence-types.js')).toBeNull();
    expect(findPersistenceUpstreamImport(P, './persistence/helper.js')).toBeNull();
    expect(findPersistenceUpstreamImport(P, '../../core/persistence/seq.js')).toBeNull();
    expect(findPersistenceUpstreamImport(P, '@dommaker/studio-shared/file-io')).toBeNull();
    expect(findPersistenceUpstreamImport(F, '../../core/store.js')).toBeNull();
  });
});

describe('rule（RuleTester）', () => {
  const tester = new RuleTester({
    languageOptions: { parser: tseslint.parser, ecmaVersion: 2022, sourceType: 'module' },
  });
  tester.run('no-deep-module-import', rule, {
    valid: [
      { code: `import { WorkUnitService } from '../workunit/index.js';`, filename: F },
      { code: `import { x } from './local.js';`, filename: F },
      { code: `const m = await import('../workunit/index.js');`, filename: F },
      { code: `import { logger } from '@dommaker/studio-shared';`, filename: F },
      { code: `import { AgentStore } from '../modules/agents/persistence.js';`, filename: 'apps/api/src/core/store.ts' },
      { code: `import type { AgentProfileData } from './persistence-types.js';`, filename: P },
      { code: `import { allocateSeq } from '../../core/persistence/seq.js';`, filename: P },
      { code: `import { createFileStoreCore } from '@dommaker/studio-shared/file-io';`, filename: P },
    ],
    invalid: [
      {
        code: `import { WorkUnitService } from '../workunit/workunit.service.js';`,
        filename: F,
        errors: [{ messageId: 'deepImport' }],
      },
      {
        code: `export { x } from '../pmo/project.service.js';`,
        filename: F,
        errors: [{ messageId: 'deepImport' }],
      },
      {
        code: `const m = await import('../agents/loop/agent-loop.js');`,
        filename: F,
        errors: [{ messageId: 'deepImport' }],
      },
      {
        code: `const { W } = require('../workunit/workunit.service.js');`,
        filename: F,
        errors: [{ messageId: 'deepImport' }],
      },
      {
        code: `import { AgentStore } from '../modules/agents/persistence.js';`,
        filename: 'apps/api/src/bootstrap/services.ts',
        errors: [{ messageId: 'deepImport' }],
      },
      {
        code: `import type { AgentProfileService } from './agent-profile.service.js';`,
        filename: P,
        errors: [{ messageId: 'persistenceUpstream' }],
      },
      {
        code: `import type { WorkUnitService } from './workunit-review.js';`,
        filename: WUP,
        errors: [{ messageId: 'persistenceUpstream' }],
      },
      {
        code: `const m = await import('./index.js');`,
        filename: P,
        errors: [{ messageId: 'persistenceUpstream' }],
      },
      {
        code: `const { getStore } = require('../../core/store.js');`,
        filename: P,
        errors: [{ messageId: 'persistenceUpstream' }],
      },
    ],
  });
  it('RuleTester 断言通过', () => {
    expect(true).toBe(true); // RuleTester 失败会直接抛错
  });
});
