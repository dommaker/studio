import type { FileStore } from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import type { HostCheckName } from '../../core/host-execution-policy.js';
import { resolveRequiredChecks } from '../../core/wu-verification-policy.js';
import { workUnitPort } from './workunit-ports.js';

/** 各业务完成路径共用：经 projectRead 端口解析项目验证政策并计算该 WU 最低检查集。 */
export async function resolveWuRequiredChecks(
  wu: { type: string; reqId?: string | null; metadata?: string | null },
  fileStore: FileStore,
): Promise<HostCheckName[]> {
  try {
    const projectRead = await workUnitPort('projectRead');
    const policy = await projectRead.resolveVerificationPolicy?.(
      { reqId: wu.reqId ?? null, metadata: wu.metadata ?? null }, fileStore,
    );
    return resolveRequiredChecks({ type: wu.type }, policy);
  } catch (error) {
    logger.warn('[WorkUnit] resolve project verification policy failed; using default checks', {
      wuType: wu.type, error: String(error),
    });
    return resolveRequiredChecks({ type: wu.type });
  }
}
