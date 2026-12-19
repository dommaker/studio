/**
 * run-facts 编译期类型锚定（apps/api/tsconfig.type-tests.json + vitest 双跑）。
 *
 * lock 5.1 类型面（无 6.0 导出）保持可编译；harness 6.0+ 导出判别联合 CheckFact /
 * RunFactReport 时，编译期断言其可赋给本层 CheckFactWire / HarnessFactReport。
 */
import { describe, it, expect } from 'vitest';
import type { CheckFactWire, HarnessFactReport } from '../run-facts.js';

type Expect<T extends true> = T;
type HarnessExports = typeof import('@dommaker/harness');

/** 镜像 harness 6.0（ADR-0044）CheckFact 判别联合，作为 5.1 类型面下的结构基线 */
type Harness60CheckFact =
  | {
      ruleId: string; required: boolean; execution: 'failed'; finding?: never; severity?: never;
      reasonCode: 'CheckerException' | 'ConfigInvalid' | 'CheckerUnregistered' | 'CommandSpawnFailed' | 'CommandTimedOut';
      message?: string; evidence: string[];
    }
  | {
      ruleId: string; required: boolean; execution: 'not_run'; finding?: never; severity?: never;
      reasonCode: 'FailFastStopped' | 'ReadOnlyPolicy';
      message?: string; evidence: string[];
    }
  | {
      ruleId: string; required: boolean; execution: 'completed'; finding: 'pass'; severity?: never; reasonCode?: never;
      message?: string; evidence: string[];
    }
  | {
      ruleId: string; required: boolean; execution: 'completed'; finding: 'fail';
      severity: 'error' | 'warning' | 'info'; reasonCode?: never;
      message?: string; evidence: string[];
    }
  | {
      ruleId: string; required: boolean; execution: 'completed'; finding: 'unknown'; severity?: never;
      reasonCode: 'EvidenceMissing' | 'ChangedFilesNotWired' | 'MtimeTie';
      message?: string; evidence: string[];
    }
  | {
      ruleId: string; required: boolean; execution: 'completed'; finding: 'not_applicable'; severity?: never;
      reasonCode: 'ConventionAbsent';
      message?: string; evidence: string[];
    };

type _MirrorCompat = Expect<Harness60CheckFact extends CheckFactWire ? true : false>;

type ExtractExport<T, K extends string> = K extends keyof T ? T[K] : never;
type RealCheckFact = ExtractExport<HarnessExports, 'CheckFact'>;
type RealRunFactReport = ExtractExport<HarnessExports, 'RunFactReport'>;

type _RealCheckFactCompat = [RealCheckFact] extends [never]
  ? true
  : Expect<RealCheckFact extends CheckFactWire ? true : false>;

type _RealReportCompat = [RealRunFactReport] extends [never]
  ? true
  : Expect<RealRunFactReport extends HarnessFactReport ? true : false>;

const _assertMirror: _MirrorCompat = true;
const _assertRealCheckFact: _RealCheckFactCompat = true;
const _assertRealReport: _RealReportCompat = true;

describe('run-facts 类型边界', () => {
  it('harness 6.0 CheckFact 判别联合可赋给 studio CheckFactWire', () => {
    const fact: Harness60CheckFact = {
      ruleId: 'x',
      required: true,
      execution: 'completed',
      finding: 'unknown',
      reasonCode: 'ChangedFilesNotWired',
      message: '变更清单未接线',
      evidence: [],
    };
    const wire: CheckFactWire = fact;
    expect(wire.reasonCode).toBe('ChangedFilesNotWired');
    expect([_assertMirror, _assertRealCheckFact, _assertRealReport]).toEqual([true, true, true]);
  });
});
