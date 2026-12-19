/**
 * #155 T5: Library 阅览室 — 跨项目 .studio/ 聚合只读层
 *
 * 功能：搜索、项目/类型筛选、文档列表（legacy 遗产文档打「遗产」徽标）。
 * E6 页面重设计：默认视图按项目分组（组内 updatedAt 降序），搜索/筛选态回退平铺。
 * 只读：无图谱、无编辑——文档随各仓演进，变更历史 = git 历史。
 */
import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { LIBRARY_DOC_STATUS_COLORS, LIBRARY_DOC_STATUS_LABELS } from '@dommaker/studio-shared/web';
import type { ListLibraryDocsQuery } from '@dommaker/studio-contract';
import { libraryApi } from '../api';
import { maintenanceApi } from '../api/maintenance';
import { usePmoDataStore } from '../stores/pmoDataStore';
import { useAsyncData } from '../hooks/useAsyncData';
import { ManualTaskButton, SkeletonText } from '../components/ui';
import { Select } from '../components/ui/Select';
import { IconLibrary } from '../components/ui/icons';
import '../styles/library.css';

interface LibraryDoc {
  id: string;
  title: string;
  kind: 'spec' | 'research' | 'adr' | 'context' | 'legacy';
  legacy: boolean;
  projectId: string;
  pmoNumber: string;
  path: string;
  status?: string;
  tags?: string[];
  updatedAt: string;
}

const kindLabels: Record<string, string> = {
  spec: '规格',
  research: '调研',
  adr: 'ADR',
  context: '上下文',
  legacy: '遗产',
};

export function LibraryPage() {
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [projectId, setProjectId] = useState('');
  // #436 B11：类型筛选（前端过滤已拉取列表，零后端改动）
  const [kind, setKind] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // P3-b 拉取页收口：取数状态机统一走 useAsyncData——
  // 手动任务成本（近 30 天 token）：error 由 hook 承接，页头渲染最小错误行 + 重试
  // （2026-09 web-ux-optional-fixes Step 1 口径，对齐 KnowledgePage costsQ，不再静默落 null）
  const costsQ = useAsyncData(() => maintenanceApi.getCosts(), []);
  const costs = costsQ.data;

  // 项目筛选下拉数据源：默认公司下的 PMO 项目清单（#456 改读 pmoDataStore：companies 单份 +
  // projects per-companyId，PMO ↔ 阅览室 TTL 内零重拉；失败静默——缺键按空列表降级，下拉留空仍可全量浏览）
  const companies = usePmoDataStore((s) => s.companies);
  const defaultCompanyId = companies?.[0]?.id;
  const projects = usePmoDataStore((s) => (defaultCompanyId ? s.projects[defaultCompanyId] : undefined)) ?? [];
  useEffect(() => {
    void usePmoDataStore.getState().ensureCompanies();
  }, []);
  useEffect(() => {
    if (defaultCompanyId) void usePmoDataStore.getState().ensureProjects(defaultCompanyId);
  }, [defaultCompanyId]);

  // 防抖后的检索条件（300ms，同原 debounceRef 定时器口径）——进 useAsyncData deps 驱动重拉；
  // 挂载首拉由 useAsyncData 自身触发（微任务推迟，时序与原实现等价）
  const [query, setQuery] = useState({ search: '', projectId: '', includeArchived: false });
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setQuery({ search, projectId, includeArchived }), 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [search, projectId, includeArchived]);

  // 文档列表：deps 渲染期重置（切条件当帧清数据回骨架，替代原 fetchDocs 内同步 setLoading）
  const docsQ = useAsyncData(async () => {
    const params: Partial<ListLibraryDocsQuery> = {};
    if (query.search) params.search = query.search;
    if (query.projectId) params.project = query.projectId;
    if (query.includeArchived) params.includeArchived = true;
    try {
      const res = await libraryApi.list(params);
      return (res.data?.data || []) as LibraryDoc[];
    } catch (err) {
      console.error('[Library] Failed to fetch docs', err);
      throw new Error('加载文档列表失败，请重试');
    }
  }, [query]);
  const docs = docsQ.data ?? [];
  const loading = docsQ.loading;
  // 批次 F-1：加载失败 error 上屏（原先 catch 只 console.error，落「暂无文档」假空态）
  const error = docsQ.error;

  const formatDate = (dateStr: string) => {
    if (!dateStr) return '';
    return new Date(dateStr).toLocaleDateString('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    });
  };

  // 类型筛选：前端过滤；kind 为空 = 全部
  const visibleDocs = kind ? docs.filter((d) => d.kind === kind) : docs;

  // E6 页面重设计：默认视图按项目分组（组头 = mc-block-label + pmoNumber + 计数，
  // 组内 updatedAt 降序、组间按组内最新文档降序）；文档量小一次全量，分组纯前端。
  // 搜索/任一筛选生效时回退平铺（分组在跨项目结果集无意义）。
  const flatView = Boolean(search || projectId || kind);
  const docGroups: Array<{ projectId: string; pmoNumber: string; docs: LibraryDoc[] }> = (() => {
    if (flatView) return [];
    const byProject = new Map<string, LibraryDoc[]>();
    for (const d of visibleDocs) {
      const arr = byProject.get(d.projectId);
      if (arr) arr.push(d);
      else byProject.set(d.projectId, [d]);
    }
    return [...byProject.entries()]
      .map(([pid, list]) => ({
        projectId: pid,
        pmoNumber: list[0].pmoNumber,
        docs: [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      }))
      .sort((a, b) => b.docs[0].updatedAt.localeCompare(a.docs[0].updatedAt));
  })();

  const renderDocRow = (doc: LibraryDoc) => (
    <div
      key={doc.id}
      data-kind={doc.kind}
      onClick={() => navigate(`/library/${encodeURIComponent(doc.id)}`)}
      className="lib-row"
      role="link"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && navigate(`/library/${encodeURIComponent(doc.id)}`)}
      title={doc.path}
    >
      <span className="lib-dot" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="lib-title">{doc.title}</span>
          {doc.legacy ? (
            <span className="text-xs px-2 py-0.5 rounded-full u-warn-dim">遗产</span>
          ) : (
            <span className="lib-kind">{kindLabels[doc.kind] || doc.kind}</span>
          )}
          <span className="lib-chip">{doc.pmoNumber}</span>
          {doc.status && (
            <span
              className={`text-xs px-2 py-0.5 rounded-full ${LIBRARY_DOC_STATUS_COLORS[doc.status] || 'u-surface-2 u-text-3'}`}
            >
              {LIBRARY_DOC_STATUS_LABELS[doc.status] || doc.status}
            </span>
          )}
          {(doc.tags || []).map((tag, i) => (
            <span key={i} className="lib-chip">{tag}</span>
          ))}
        </div>
        <div className="lib-path mt-0.5">{doc.path}</div>
      </div>
      <span className="lib-date">{formatDate(doc.updatedAt)}</span>
    </div>
  );

  return (
    <div className="h-full flex flex-col u-page-bg">
      {/* Header */}
      <div className="u-page-head">
        <div className="flex items-center justify-between">
          <h1 className="page-title">阅览室</h1>
          <div className="flex gap-2 items-center">
            {/* 成本子拉取失败：最小错误行 + 重试（KnowledgePage costsQ 同款口径） */}
            {costsQ.error && (
              <div className="p-2 rounded u-err-dim u-err text-sm flex items-center gap-2">
                <span>{costsQ.error}</span>
                <button onClick={costsQ.reload} className="btn btn-secondary btn-sm">重试</button>
              </div>
            )}
            <ManualTaskButton
              label="语义审查"
              costTokens={costs?.byTrigger['doc-semantic-review']}
              onRun={async () => {
                const r = await maintenanceApi.fireTrigger('doc-semantic-review');
                if (r.workUnit?.id) {
                  navigate(`/workunits/${r.workUnit.id}`);
                  return '已创建审查任务，可在任务列表查看';
                }
                return '已创建审查任务';
              }}
            />
          </div>
        </div>

        {/* Search + project filter */}
        <div className="flex gap-2 mt-4">
          <input
            type="text"
            placeholder="搜索文档标题或内容..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="input flex-1"
          />
          <Select
            value={projectId}
            onChange={setProjectId}
            options={[
              { value: '', label: '全部项目' },
              ...projects.map((p) => ({ value: p.id, label: `${p.pmoNumber} ${p.title}` })),
            ]}
            className="flex-1 min-w-0 sm:flex-none sm:w-[220px]"
            aria-label="项目筛选"
          />
          <Select
            value={kind}
            onChange={setKind}
            options={[
              { value: '', label: '全部类型' },
              ...Object.entries(kindLabels).map(([value, label]) => ({ value, label })),
            ]}
            className="flex-1 min-w-0 sm:flex-none sm:w-[140px]"
            aria-label="类型筛选"
          />
          <label className="flex items-center gap-2 text-sm whitespace-nowrap">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            含历史归档
          </label>
        </div>
      </div>

      {/* Content（#436 B11：收 max-w-5xl 对齐 §4.7 内容档） */}
      <div className="flex-1 overflow-auto u-page-px pb-8 pt-6">
        <div className="max-w-5xl">
        {/* 批次 F-1：加载失败错误条（抄 PMOPage u-err-dim 错误条 + 重试模式），失败不再落「暂无文档」假空态 */}
        {!loading && error && (
          <div className="mb-3 p-3 rounded u-err-dim u-err text-sm flex items-center justify-between">
            <span>{error}</span>
            <button onClick={docsQ.reload} className="btn btn-secondary btn-sm">重试</button>
          </div>
        )}
        {loading ? (
          // 批次 F-3：加载态骨架（批次 E-2 ui/Skeleton 正本）——列表行形态
          <SkeletonText lines={8} className="space-y-3" />
        ) : error ? null : visibleDocs.length === 0 ? (
          // 批次 F-4：空态归 .empty-state 正本（图标 + 文案 + 说明），区分「真空 vs 筛选无结果」
          <div className="empty-state">
            <div className="empty-icon"><IconLibrary size={32} /></div>
            {search || projectId || kind ? (
              <>
                <p>没有匹配的文档</p>
                <p className="text-sm mt-2">调整或清除搜索/筛选条件后再查看</p>
              </>
            ) : (
              <>
                <p>暂无文档</p>
                <p className="text-sm mt-2">文档来自各项目仓库的 .studio/ 目录（specs、调研、ADR、CONTEXT 等），随各仓演进自动聚合到这里</p>
              </>
            )}
          </div>
        ) : flatView ? (
          <div className="lib-list">
            {visibleDocs.map(renderDocRow)}
          </div>
        ) : (
          <div className="space-y-6">
            {docGroups.map((group) => (
              <div key={group.projectId}>
                <h2 className="mc-block-label mc-block-label-gap-2">
                  {group.pmoNumber} · {group.docs.length} 篇
                </h2>
                <div className="lib-list">
                  {group.docs.map(renderDocRow)}
                </div>
              </div>
            ))}
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

