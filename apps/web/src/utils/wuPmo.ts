// WU → PMO 项目解析共享正本（2026-08 归因统一；自 WorkUnitDetailPage.resolvePmo 提取，#630 删除确认框复用）：
// ① 创建期归因戳 task.pmoId（typed 公开读模型）直查；
// ② 否则 reqId → requirement.projectId（REQ 别名视图 projectId = PMO 自身 id）。
// 全部 best-effort：解析不到 → null（调用方按「未归属」降级展示），不阻断主流程。
// M2：改读 typed task 分区（服务端 snapshotToData 统一投影），不再解析原始 metadata。
import { projectApi } from '../api/index';
import { requirementApi } from '../api/requirements';
import type { WorkUnit } from '../api/workunit';

export interface WuPmoInfo {
  id: string;
  pmoNumber: string;
  title: string;
}

/** 归因戳：typed task.pmoId（服务端缺省 null；旧负载无 task 分区 → null，同旧坏 JSON 容错语义） */
function stampOf(wu: WorkUnit): string | null {
  const stamp = wu.task?.pmoId;
  return typeof stamp === 'string' && stamp ? stamp : null;
}

/** 单 WU 归属解析（等价 WorkUnitDetailPage 原 resolvePmo） */
export async function resolveWuPmo(wu: WorkUnit): Promise<WuPmoInfo | null> {
  let projectId = stampOf(wu);
  if (!projectId && wu.reqId) {
    try {
      const reqRes = await requirementApi.get(wu.reqId);
      projectId = reqRes.data.data.projectId ?? null;
    } catch { return null; }
  }
  if (!projectId) return null;
  try {
    // 契约驱动迁移（批次 2/7）：单体响应统一 { data } 壳（原裸对象）
    const res = await projectApi.get(projectId);
    const p = res.data.data as { id?: unknown; pmoNumber?: unknown; title?: unknown };
    if (typeof p.id !== 'string' || typeof p.pmoNumber !== 'string') return null;
    return { id: p.id, pmoNumber: p.pmoNumber, title: typeof p.title === 'string' ? p.title : '' };
  } catch { return null; }
}

/** 批量归属解析（#630 删除确认框在途清单）：reqId/projectId 按 promise 去重，避免逐 WU N+1 */
export async function resolveWuPmoBatch(wus: WorkUnit[]): Promise<Map<string, WuPmoInfo | null>> {
  const reqCache = new Map<string, Promise<string | null>>();
  const projCache = new Map<string, Promise<WuPmoInfo | null>>();

  const projectOf = (projectId: string): Promise<WuPmoInfo | null> => {
    let p = projCache.get(projectId);
    if (!p) {
      p = projectApi.get(projectId)
        .then((res) => {
          const d = res.data.data as { id?: unknown; pmoNumber?: unknown; title?: unknown };
          if (typeof d.id !== 'string' || typeof d.pmoNumber !== 'string') return null;
          return { id: d.id, pmoNumber: d.pmoNumber, title: typeof d.title === 'string' ? d.title : '' };
        })
        .catch(() => null);
      projCache.set(projectId, p);
    }
    return p;
  };

  const projectIdOfReq = (reqId: string): Promise<string | null> => {
    let p = reqCache.get(reqId);
    if (!p) {
      p = requirementApi.get(reqId)
        .then((res) => res.data.data.projectId ?? null)
        .catch(() => null);
      reqCache.set(reqId, p);
    }
    return p;
  };

  const out = new Map<string, WuPmoInfo | null>();
  await Promise.all(wus.map(async (wu) => {
    const stamp = stampOf(wu);
    let projectId = stamp;
    if (!projectId && wu.reqId) projectId = await projectIdOfReq(wu.reqId);
    out.set(wu.id, projectId ? await projectOf(projectId) : null);
  }));
  return out;
}
