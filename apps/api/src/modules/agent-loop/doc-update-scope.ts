/** #767：文档执行范围守卫。批准清单不可变，越界只产生新的 pending 申请。 */
import { statSync } from 'node:fs';
import type { FileStore } from '@dommaker/studio-shared';
import { withDirectoryCapability } from '@dommaker/studio-shared/node';
import { execTrustedAgentGitAsync } from '../../core/exec-async.js';
import { requestDocUpdate, type DocUpdateRequestResult, type WorkUnitData, type WorkUnitMetadata } from '../workunit/index.js';

function normalizeFile(file: string, repository: string): string {
  const root = repository.replace(/\\/g, '/').replace(/\/+$/, '');
  let value = file.trim().replace(/\\/g, '/');
  if (root && value.startsWith(`${root}/`)) value = value.slice(root.length + 1);
  return value.replace(/^\.\//, '').replace(/^\/+/, '');
}

export function findOutOfScopeDocFiles(metadata: WorkUnitMetadata, modifiedFiles: string[]): string[] {
  const request = metadata.docUpdateRequest;
  if (!request) return [];
  const approved = new Set(request.documents.map(doc => normalizeFile(doc.path, request.repository)));
  return [...new Set(modifiedFiles
    .map(file => normalizeFile(file, request.repository))
    .filter(file => file && (request.mode === 'review'
      ? !file.startsWith('.studio/research/')
      : !approved.has(file))))];
}

function parsePorcelainPaths(output: string): string[] {
  return output.split('\n').filter(Boolean).map(line => {
    const path = line.slice(3);
    const rename = path.lastIndexOf(' -> ');
    return rename >= 0 ? path.slice(rename + 4) : path;
  });
}

/** COMPLETE 时补查真实 Git，覆盖 Bash 等不进入 Write/Edit 工具事件的修改。 */
export async function listWorkspaceChangedFiles(
  cwd: string,
  baseBranch?: string,
  includeIgnoredResearch = false,
  researchChangedSince?: string,
): Promise<string[]> {
  return withDirectoryCapability(cwd, async capabilityCwd => {
    const files = new Set<string>();
    if (baseBranch) {
      try {
        const diff = await execTrustedAgentGitAsync(['diff', '--name-only', `${baseBranch}..HEAD`], {
          cwd: capabilityCwd, timeout: 5000,
        });
        for (const file of diff.split('\n').filter(Boolean)) files.add(file);
      } catch { /* 与普通完成守卫一致：Git 探测失败不伪造越界事实 */ }
    }
    try {
      const status = await execTrustedAgentGitAsync(['status', '--porcelain'], { cwd: capabilityCwd, timeout: 5000 });
      for (const file of parsePorcelainPaths(status)) files.add(file);
    } catch { /* 同上 */ }
    if (includeIgnoredResearch) {
      try {
        // .studio/research 通常被忽略；只对该目录定向取 ignored，避免把 node_modules 等纳入范围。
        const research = await execTrustedAgentGitAsync([
          'status', '--porcelain', '--ignored=traditional', '--untracked-files=all', '--', '.studio/research',
        ], { cwd: capabilityCwd, timeout: 5000 });
        const since = researchChangedSince ? Date.parse(researchChangedSince) : Number.NaN;
        for (const file of parsePorcelainPaths(research)) {
          // ignored 目录的历史文件不能冒充本轮产物；缺本轮开始时间时 fail-closed。
          if (!Number.isFinite(since)) continue;
          try {
            if (statSync(`${capabilityCwd}/${file}`).mtimeMs < since) continue;
            files.add(file);
          } catch { /* 文件已消失或不可读，不算有效产物 */ }
        }
      } catch { /* 同上 */ }
    }
    return [...files];
  });
}

export async function requestDocScopeExpansion(
  wu: WorkUnitData,
  metadata: WorkUnitMetadata,
  modifiedFiles: string[],
  fileStore: FileStore,
): Promise<{ files: string[]; request: DocUpdateRequestResult } | null> {
  const approved = metadata.docUpdateRequest;
  if (!approved) return null;
  const files = findOutOfScopeDocFiles(metadata, modifiedFiles);
  if (files.length === 0) return null;

  const request = await requestDocUpdate({
    repository: approved.repository,
    directory: approved.directory,
    problem: `工单 ${wu.id} 出现批准范围外文件修改信号，需复核`,
    mode: 'review',
    channelId: wu.channelId ?? undefined,
    sourceWorkUnitId: wu.id,
    parentId: wu.id,
    documents: files.map(file => ({
      path: file,
      currentClaim: '原申请未包含该文件；其文档说法和内容尚未核对',
      codeActual: '该文件出现在本步 modifiedFiles 或 Git diff 中；是否实际修改及是否纳入均需人工复核',
      evidence: [`WorkUnit ${wu.id}`, `modifiedFiles: ${file}`],
    })),
    exclusions: [...approved.exclusions, `不自动扩大原工单 ${wu.id} 的批准范围`],
  }, fileStore);
  return { files, request };
}
