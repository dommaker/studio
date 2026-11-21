/**
 * Library service — 阅览室（#155 T5）
 *
 * 跨项目 `.studio/` 文档面的聚合只读层：
 * 缺省遍历全部有 gitRepo 的 PMO 项目，读各仓 `.studio/` 下的
 * specs/、research/、CONTEXT.md + 仓根 docs/adr/（ADR 例外：2026-08-21
 * 落点模型裁决，原 .studio/adr/ 约定废止）；legacy-sdd/<slug>/ 三层遗产
 * 默认排除，includeArchived=true 才进入列表/搜索，详情仍可只读直达。
 *
 * 写侧判死：library 无任何写路径——文档随仓演进，变更历史 = git 历史。
 * 单仓读失败（目录不存在/权限）不炸整体，跳过并 logger.warn。
 *
 * #321：全部文件读路径（markdown 读 + readdir + legacy）收进 FileStore 读穿
 * seam（mtime 校验，ADR 2026-08-24-cache-seam-decision-rules 决策树第 1 问）——
 * 命中仅 stat 校验不重读内容；外部进程写入经 mtime 变化触发重读，无跨进程脏读。
 * 对外部项目仓零写入（不落 _index.md 等任何索引文件）。
 */

import * as path from 'node:path';
import {
  FileStore,
  listLegacySddDocs,
  readLegacySddDoc,
} from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import { legacySddDir } from '@dommaker/studio-shared/studio-dir';
import { projectService, type ProjectData } from '../pmo/index.js';
import { getStore } from '../../core/store.js';


// FileStore 读穿缓存为模块级（按绝对路径 key），实例 baseDir 无关

// ── Types ──

export type LibraryKind = 'spec' | 'research' | 'adr' | 'context' | 'legacy';

export interface LibraryListItem {
  id: string;            // `${projectId}:${relPath}`（relPath 相对 .studio/；adr 相对仓根 docs/adr/；legacy 为 legacy-sdd/<slug>）
  title: string;
  kind: LibraryKind;
  legacy: boolean;
  projectId: string;     // PMO 项目真值 id
  pmoNumber: string;
  path: string;          // relPath（相对 .studio/；adr 为 docs/adr/<name>.md 相对仓根）
  status?: string;
  tags?: string[];
  updatedAt: string;
}

export interface LibraryDocDetail extends LibraryListItem {
  content: string;             // 普通文档 = 去 frontmatter 正文；legacy = requirement body
  requirement?: string | null; // legacy 三段
  design?: string | null;
  task?: string | null;
}

// ── 目录 → kind 映射 ──
// root: 'studio' = 相对 .studio/ 根；'repo' = 相对仓根（ADR 家 = docs/adr/，#305）

const KIND_DIRS: Array<{ dir: string; kind: LibraryKind; root: 'studio' | 'repo' }> = [
  { dir: 'specs', kind: 'spec', root: 'studio' },
  { dir: 'research', kind: 'research', root: 'studio' },
  { dir: 'docs/adr', kind: 'adr', root: 'repo' },
];

const LEGACY_PREFIX = 'legacy-sdd/';

// ── Helpers ──

/** title 兜底链：frontmatter title → 首个 H1 → 文件名 */
function extractTitle(meta: Record<string, unknown>, body: string, fallback: string): string {
  if (typeof meta.title === 'string' && meta.title.trim()) return meta.title.trim();
  const h1 = body.match(/^#\s+(.+)$/m);
  if (h1) return h1[1].trim();
  return fallback;
}

interface ParsedDoc {
  meta: Record<string, unknown>;
  body: string;
  mtime: string;
}

/**
 * 经 FileStore 读穿 seam 读 markdown（mtime 校验，命中零内容重读）。
 * 保持原逐文件容错语义：任何读失败按缺文档处理（返回 null），由调用方跳过。
 */
async function readMarkdownDoc(absPath: string): Promise<ParsedDoc | null> {
  let doc: { meta: Record<string, unknown>; body: string; mtimeMs: number } | null;
  try {
    doc = await getStore().readDocWithMtime(path.dirname(absPath), path.basename(absPath, '.md'));
  } catch {
    return null;
  }
  if (!doc) return null;
  return { meta: doc.meta, body: doc.body, mtime: new Date(doc.mtimeMs).toISOString() };
}

function metaUpdatedAt(meta: Record<string, unknown>, mtime: string): string {
  return (typeof meta.updatedAt === 'string' && meta.updatedAt) || mtime;
}

/** legacy 与普通 markdown 同为逐文档容错；no-follow/权限错误按缺文档跳过。 */
async function readLegacyMarkdownDoc(baseDir: string, slug: string, layer: 'requirement' | 'design' | 'task') {
  try {
    return await readLegacySddDoc(baseDir, slug, layer);
  } catch {
    return null;
  }
}

/** 项目聚合对象（带 gitRepo 收窄过的 ProjectData） */
type LibraryProject = ProjectData & { gitRepo: string };

/** 有 gitRepo 的 PMO 项目清单；projectId 收窄时只取该项目 */
async function listLibraryProjects(projectId?: string): Promise<LibraryProject[]> {
  // list 分页默认 20——聚合要全量，显式放大 limit
  const all = await projectService.list({ limit: 10000 });
  return all.filter((p): p is LibraryProject =>
    Boolean(p.gitRepo) && (!projectId || p.id === projectId),
  );
}

/** 扫单个项目仓的 .studio/，产出全部 list item（含 legacy） */
async function scanProjectDocs(project: LibraryProject, includeArchived = false): Promise<Array<{ item: LibraryListItem; body: string }>> {
  const studioRoot = path.join(project.gitRepo, '.studio');
  const results: Array<{ item: LibraryListItem; body: string }> = [];
  const base = { projectId: project.id, pmoNumber: project.pmoNumber };

  // specs/ research/ 在 .studio/ 下，docs/adr/ 在仓根（root 字段决定基座）
  for (const { dir, kind, root } of KIND_DIRS) {
    const absDir = path.join(root === 'repo' ? project.gitRepo : studioRoot, dir);
    let entries: import('node:fs').Dirent[];
    try {
      entries = await getStore().readdir(absDir);
    } catch {
      continue; // 目录不存在 = 该仓无此面，不算失败
    }
    for (const entry of entries.filter(e => e.isFile() && e.name.endsWith('.md'))) {
      const relPath = `${dir}/${entry.name}`;
      const doc = await readMarkdownDoc(path.join(absDir, entry.name));
      if (!doc) continue;
      results.push({
        item: {
          id: `${project.id}:${relPath}`,
          title: extractTitle(doc.meta, doc.body, entry.name),
          kind,
          legacy: false,
          ...base,
          path: relPath,
          updatedAt: metaUpdatedAt(doc.meta, doc.mtime),
        },
        body: doc.body,
      });
    }
  }

  // CONTEXT.md（单文件面）
  const ctx = await readMarkdownDoc(path.join(studioRoot, 'CONTEXT.md'));
  if (ctx) {
    results.push({
      item: {
        id: `${project.id}:CONTEXT.md`,
        title: extractTitle(ctx.meta, ctx.body, 'CONTEXT.md'),
        kind: 'context',
        legacy: false,
        ...base,
        path: 'CONTEXT.md',
        updatedAt: metaUpdatedAt(ctx.meta, ctx.mtime),
      },
      body: ctx.body,
    });
  }

  // legacy-sdd 仅显式归档查询时扫描；详情仍可按 id 直达只读翻阅。
  if (includeArchived) {
    const legacyBase = legacySddDir(project.gitRepo);
    for (const slug of await listLegacySddDocs(legacyBase)) {
      const req = await readLegacyMarkdownDoc(legacyBase, slug, 'requirement');
      if (!req) continue;
      const relPath = `${LEGACY_PREFIX}${slug}`;
      results.push({
        item: {
          id: `${project.id}:${relPath}`,
          title: req.meta.title ?? slug,
          kind: 'legacy',
          legacy: true,
          ...base,
          path: relPath,
          status: req.meta.status,
          tags: req.meta.tags,
          updatedAt: req.meta.updatedAt ?? req.meta.createdAt ?? '',
        },
        body: req.body,
      });
    }
  }

  return results;
}

// ── listLibraryDocs ──

/**
 * 聚合列出全部项目仓的 .studio/ 文档。
 * search = title + 正文（legacy 正文 = requirement body）子串匹配，大小写不敏感。
 */
export async function listLibraryDocs(filters: {
  projectId?: string;
  search?: string;
  includeArchived?: boolean;
}): Promise<LibraryListItem[]> {
  const projects = await listLibraryProjects(filters.projectId);
  const docs: LibraryListItem[] = [];
  const q = filters.search?.toLowerCase();

  for (const project of projects) {
    let scanned: Array<{ item: LibraryListItem; body: string }>;
    try {
      scanned = await scanProjectDocs(project, filters.includeArchived);
    } catch (err) {
      // 单仓失败不炸整体
      logger.warn('[Library] Scan project failed, skipped', { projectId: project.id, gitRepo: project.gitRepo, error: String(err) });
      continue;
    }
    for (const { item, body } of scanned) {
      if (q && !item.title.toLowerCase().includes(q) && !body.toLowerCase().includes(q)) continue;
      docs.push(item);
    }
  }

  // updatedAt desc
  docs.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : -1));
  return docs;
}

// ── getLibraryDoc ──

/** kind 从 relPath 前缀反解；不在已知面内返回 null（404 口径） */
function kindFromRelPath(relPath: string): LibraryKind | null {
  for (const { dir, kind } of KIND_DIRS) {
    if (relPath.startsWith(`${dir}/`) && relPath.endsWith('.md')) return kind;
  }
  if (relPath === 'CONTEXT.md') return 'context';
  return null;
}

/**
 * 按 `projectId:relPath` 取文档详情。
 * 校验项目存在且路径 resolve 后落在对应文档面根内（.studio/ 根或仓根 docs/adr/，防路径穿越）。
 */
export async function getLibraryDoc(id: string): Promise<LibraryDocDetail | null> {
  const sep = id.indexOf(':');
  if (sep <= 0 || sep === id.length - 1) return null;
  const projectId = id.slice(0, sep);
  const relPath = id.slice(sep + 1);

  const project = await projectService.get(projectId);
  if (!project?.gitRepo) return null;
  const studioRoot = path.resolve(project.gitRepo, '.studio');
  const base = { projectId: project.id, pmoNumber: project.pmoNumber };

  // legacy-sdd/<slug>：三段式遗产文档
  if (relPath.startsWith(LEGACY_PREFIX)) {
    const slug = relPath.slice(LEGACY_PREFIX.length);
    if (!slug || slug.includes('/') || slug === '.' || slug === '..') return null;
    const legacyBase = legacySddDir(project.gitRepo);
    const req = await readLegacyMarkdownDoc(legacyBase, slug, 'requirement');
    if (!req) return null;
    const design = await readLegacyMarkdownDoc(legacyBase, slug, 'design');
    const task = await readLegacyMarkdownDoc(legacyBase, slug, 'task');
    return {
      id,
      title: req.meta.title ?? slug,
      kind: 'legacy',
      legacy: true,
      ...base,
      path: relPath,
      content: req.body,
      requirement: req.body,
      design: design?.body ?? null,
      task: task?.body ?? null,
      status: req.meta.status,
      tags: req.meta.tags,
      updatedAt: req.meta.updatedAt ?? req.meta.createdAt ?? '',
    };
  }

  const kind = kindFromRelPath(relPath);
  if (!kind) return null;

  // 防路径穿越：resolve 后必须落在对应文档面根内。
  // repo 面（docs/adr/）锚定面目录本身而非仓根——避免 docs/adr/../ 暴露全仓。
  const entry = KIND_DIRS.find(d => relPath.startsWith(`${d.dir}/`));
  let abs: string;
  let faceRoot: string;
  if (entry?.root === 'repo') {
    faceRoot = path.resolve(project.gitRepo, entry.dir);
    abs = path.resolve(faceRoot, relPath.slice(entry.dir.length + 1));
  } else {
    faceRoot = studioRoot;
    abs = path.resolve(studioRoot, relPath);
  }
  if (!abs.startsWith(faceRoot + path.sep)) return null;

  const doc = await readMarkdownDoc(abs);
  if (!doc) return null;
  return {
    id,
    title: extractTitle(doc.meta, doc.body, path.basename(relPath)),
    kind,
    legacy: false,
    ...base,
    path: relPath,
    content: doc.body,
    updatedAt: metaUpdatedAt(doc.meta, doc.mtime),
  };
}
