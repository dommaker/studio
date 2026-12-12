import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const API_SRC = path.resolve(__dirname, '../../..');

const consumers = [
  { file: 'modules/agent-loop/prompt-composer.ts', call: 'knowledgePorts.consume.injectContext' },
  { file: 'modules/knowledge/execution-learning.ts', call: 'knowledgePorts.produce' },
  { file: 'modules/agent-loop/loop/loop-step.ts', call: 'knowledgePorts.track.recordOutcome' },
  { file: 'modules/knowledge/review-adapter.ts', call: 'knowledgePorts.lifecycle.promote' },
  { file: 'modules/knowledge/review-adapter.ts', call: 'knowledgePorts.lifecycle.demote' },
  // M4 T2（2026-12）：triage 改经本模块 triage-knowledge-port 出口缝消费 resolve 能力
  // （装配期 DI，bootstrap/module-sinks.ts 注入），resolve 的真实生产调用点随之落在组合根。
  { file: 'bootstrap/module-sinks.ts', call: 'knowledgePorts.resolve.createResolution' },
  { file: 'modules/agent-auditor/auditor-rules.ts', call: 'knowledgePorts.measure.getStats' },
];

describe('Knowledge 六能力真实生产消费（ARCH-06）', () => {
  it.each(consumers)('$file 经 $call 消费窄口', ({ file, call }) => {
    const source = fs.readFileSync(path.join(API_SRC, file), 'utf8');
    expect(source).toContain(call);
    expect(source).not.toMatch(/import\s*\{\s*knowledgeService\s*\}/);
  });
});
