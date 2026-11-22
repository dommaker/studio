import { describe, expectTypeOf, it } from 'vitest';
import type * as AgentRunnerModule from '../agent-runner.js';

// @ts-expect-error OutputEvent 别名已删除，调用方直接使用共享包 StreamEvent
type RemovedOutputEvent = AgentRunnerModule.OutputEvent;

describe('AgentRunner 公共类型', () => {
  it('不再暴露 OutputEvent 别名', () => {
    expectTypeOf<RemovedOutputEvent>();
  });
});
