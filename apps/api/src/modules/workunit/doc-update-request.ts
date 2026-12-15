/**
 * #767：文档更新统一申请入口。发现侧只提交结构化事实；本服务负责证据校验、
 * pending 人闸、频道说明和同问题去重，不调用模型，也不直接修改文档。
 */
import { createHash } from 'node:crypto';
import type { FileStore } from '@dommaker/studio-shared';
import { getWorkUnitStore } from '../../core/store.js';
import type { WorkUnitStore } from './persistence.js';
import type { WorkUnitSnapshot } from './persistence-types.js';
import { WorkUnitService } from './workunit-review.js';
import { parseSnapshotMetadata } from './run-partitions.js';
import { postWuSystemMessage } from './wu-messenger.js';
import type { DocUpdateIssue, DocUpdateRequestMetadata } from './workunit.types.js';
import { workUnitPort } from './workunit-ports.js';

export interface DocUpdateFinding extends DocUpdateIssue {
  channelId?: string;
  sourceWorkUnitId?: string;
  /** 仅执行中扩范围时挂为子单；普通语义审查只保留来源，不改变父子状态链。 */
  parentId?: string;
}

export type DocUpdateRequestResult =
  | { outcome: 'created'; workUnitId: string }
  | { outcome: 'duplicate'; workUnitId: string }
  | { outcome: 'invalid'; errors: string[] };

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizePath(value: string): string {
  return text(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function normalizeFinding(input: DocUpdateFinding): Omit<DocUpdateRequestMetadata, 'key' | 'fingerprint'> {
  return {
    repository: normalizePath(input.repository),
    directory: normalizePath(input.directory),
    problem: text(input.problem),
    mode: input.mode === 'review' ? 'review' : 'update',
    documents: (Array.isArray(input.documents) ? input.documents : []).map(doc => ({
      path: normalizePath(doc.path),
      currentClaim: text(doc.currentClaim),
      codeActual: text(doc.codeActual),
      evidence: Array.isArray(doc.evidence) ? doc.evidence.map(text).filter(Boolean) : [],
    })),
    exclusions: (Array.isArray(input.exclusions) ? input.exclusions : []).map(text).filter(Boolean),
    ...(text(input.sourceWorkUnitId) ? { sourceWorkUnitId: text(input.sourceWorkUnitId) } : {}),
  };
}

function validate(request: Omit<DocUpdateRequestMetadata, 'key' | 'fingerprint'>, channelId: string): string[] {
  const errors: string[] = [];
  if (!request.repository) errors.push('缺少仓库');
  if (!request.directory) errors.push('缺少目录');
  if (!request.problem) errors.push('缺少具体问题');
  if (!channelId) errors.push('缺少对应频道');
  if (request.documents.length === 0) errors.push('至少列出一个准备复核或修改的文档');
  for (const [index, doc] of request.documents.entries()) {
    const label = `文档 ${index + 1}`;
    if (!doc.path) errors.push(`${label}缺少路径`);
    if (!doc.currentClaim) errors.push(`${label}缺少文档当前说法`);
    if (!doc.codeActual) errors.push(`${label}缺少代码实际情况`);
    if (doc.evidence.length === 0) errors.push(`${label}缺少可核对证据`);
  }
  return errors;
}

function requestIdentity(request: Omit<DocUpdateRequestMetadata, 'key' | 'fingerprint'>): Pick<DocUpdateRequestMetadata, 'key' | 'fingerprint'> {
  return {
    key: hash({ repository: request.repository, directory: request.directory, problem: request.problem }),
    fingerprint: hash({
      mode: request.mode,
      documents: request.documents,
      exclusions: request.exclusions,
    }),
  };
}

function findDuplicate(snapshots: WorkUnitSnapshot[], identity: Pick<DocUpdateRequestMetadata, 'key' | 'fingerprint'>): WorkUnitSnapshot | null {
  for (const snapshot of snapshots) {
    const request = parseSnapshotMetadata(snapshot).docUpdateRequest;
    if (!request || request.key !== identity.key) continue;
    if (!['done', 'closed'].includes(snapshot.status) || request.fingerprint === identity.fingerprint) return snapshot;
  }
  return null;
}

function buildScope(request: DocUpdateRequestMetadata): string {
  const action = request.mode === 'review' ? '复核' : '更新';
  return [
    `${action}文档：${request.problem}`,
    ...request.documents.map(doc => `- ${doc.path}`),
    ...(request.mode === 'review' ? ['只读复核；结论写 .studio/research/，不得修改被复核文件。'] : []),
    '本次不包含：',
    ...(request.exclusions.length > 0 ? request.exclusions.map(item => `- ${item}`) : ['- 未列明的任何文件']),
    '执行中如发现额外文档需求，必须暂停并重新申请，不得自行扩大范围。',
  ].join('\n');
}

export function renderDocUpdateRequestMessage(request: DocUpdateRequestMetadata, workUnitId: string): string {
  const title = request.mode === 'review' ? '文档复核申请' : '文档更新申请';
  const documents = request.documents.map((doc, index) => [
    `${index + 1}. ${doc.path}`,
    `   文档当前说法：${doc.currentClaim}`,
    `   代码实际情况：${doc.codeActual}`,
    `   证据：${doc.evidence.join('；')}`,
  ].join('\n'));
  return [
    `${title}（WU ${workUnitId.slice(0, 8)}）`,
    `问题：${request.problem}`,
    `仓库：${request.repository}`,
    `目录：${request.directory}`,
    ...documents,
    '本次不包含：',
    ...(request.exclusions.length > 0 ? request.exclusions.map(item => `- ${item}`) : ['- 未列明的任何文件']),
    '批准范围已写入工单；批准后才会开放认领，拒绝或未批准不会执行。',
  ].join('\n');
}

async function resolveChannelId(input: DocUpdateFinding, workUnitStore: WorkUnitStore): Promise<string> {
  const explicit = text(input.channelId);
  if (explicit) return explicit;
  if (input.sourceWorkUnitId) {
    const source = (await workUnitStore.getIndex({ id: input.sourceWorkUnitId }))[0];
    if (source?.channelId) return source.channelId;
  }
  const system = (await (await workUnitPort('channel')).list({ name: '#系统', excludeArchived: true }))
    .find(channel => channel.name === '#系统');
  return system?.id ?? '';
}

export async function requestDocUpdate(input: DocUpdateFinding, fileStore: FileStore): Promise<DocUpdateRequestResult> {
  const workUnitStore = getWorkUnitStore();
  const normalized = normalizeFinding(input);
  const channelId = await resolveChannelId(input, workUnitStore);
  const errors = validate(normalized, channelId);
  if (errors.length > 0) return { outcome: 'invalid', errors };

  const request: DocUpdateRequestMetadata = { ...normalized, ...requestIdentity(normalized) };
  const workUnits = new WorkUnitService(fileStore, undefined, workUnitStore);
  const before = findDuplicate(await workUnitStore.listBoundedSnapshots(), request);
  if (before) return { outcome: 'duplicate', workUnitId: before.id };

  const scope = buildScope(request);
  const created = await workUnits.createGuarded({
    type: request.mode === 'review' ? 'analysis' : 'task',
    status: 'pending',
    scope,
    channelId,
    ...(input.parentId ? { parentId: input.parentId } : {}),
    metadata: {
      creationMode: 'doc-update-request',
      docUpdateRequest: request,
      workspaceRoot: request.repository,
      files: request.documents.map(doc => doc.path),
      ac: [
        request.mode === 'review'
          ? `只能复核清单中的文档，不得修改被复核文件：${request.documents.map(doc => doc.path).join('、')}`
          : `只能修改批准清单中的文档：${request.documents.map(doc => doc.path).join('、')}`,
        '发现额外文档或超出排除范围时暂停并重新申请，不得自行扩大范围',
      ],
    },
  }, snapshots => !findDuplicate(snapshots, request));

  if (!created) {
    const duplicate = findDuplicate(await workUnitStore.listBoundedSnapshots(), request);
    if (duplicate) return { outcome: 'duplicate', workUnitId: duplicate.id };
    throw new Error('文档申请未创建：去重守卫拒绝且找不到已有工单');
  }

  await postWuSystemMessage(created, renderDocUpdateRequestMessage(request, created.id), {
    milestone: true,
    fileStore,
  });
  return { outcome: 'created', workUnitId: created.id };
}
