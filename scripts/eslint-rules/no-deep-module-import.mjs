/**
 * local/no-deep-module-import — 模块边界规则（P2-c 立界，docs/architecture/target-architecture.md）
 *
 * 硬规则：跨模块只允许 import 对方模块根 index.ts 的公共面。
 * modules/X/** 深路径被 modules/Y/**（Y≠X）或 apps/api/src 其他位置 import → error。
 *
 * 覆盖：静态 import / export-from / 动态 import() / require()。
 * 白名单（测试、route-registry 等基础设施）在 eslint.config.mjs 以 files 块关闭本规则实现。
 */
import path from 'node:path';

const SRC_ROOT = 'apps/api/src';
const SOURCE_EXTENSION = String.raw`(ts|tsx|js|mts|cts)`;
const INDEX_FILE = new RegExp(`^index\\.${SOURCE_EXTENSION}$`);
const PERSISTENCE_FILE = new RegExp(`^persistence\\.${SOURCE_EXTENSION}$`);
const PERSISTENCE_TYPES_FILE = new RegExp(`^persistence-types\\.${SOURCE_EXTENSION}$`);

function sameFile(left, right) {
  return path.resolve(left) === path.resolve(right);
}

function isPersistenceLeaf(filename, modulesRoot) {
  const rel = path.relative(modulesRoot, filename);
  const segs = rel.split(path.sep);
  return segs.length === 2 && PERSISTENCE_FILE.test(segs[1]);
}

/**
 * 判定一次 import 是否越界。
 * 返回 null（合法）或 { module, deepPath }（违规）。
 */
export function findDeepModuleImport(filename, specifier, srcRoot = SRC_ROOT) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const modulesRoot = path.join(srcRoot, 'modules');
  const resolved = path.normalize(path.join(path.dirname(filename), specifier));
  const rel = path.relative(modulesRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segs = rel.split(path.sep);
  const mod = segs[0];
  // 消费方自身模块：内部深引用合法
  const consRel = path.relative(modulesRoot, filename);
  const consMod = consRel.startsWith('..') ? null : consRel.split(path.sep)[0];
  if (consMod === mod) return null;
  const rest = segs.slice(1).join('/');
  if (!rest || INDEX_FILE.test(rest)) return null; // 模块根 barrel，合法
  if (PERSISTENCE_FILE.test(rest) && sameFile(filename, path.join(srcRoot, 'core/store.ts'))) return null;
  return { module: mod, deepPath: rest };
}

/** persistence 叶文件不得反引业务 service、模块 barrel 或组合根。 */
export function findPersistenceUpstreamImport(filename, specifier, srcRoot = SRC_ROOT) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const modulesRoot = path.join(srcRoot, 'modules');
  if (!isPersistenceLeaf(filename, modulesRoot)) return null;
  const resolved = path.normalize(path.join(path.dirname(filename), specifier));
  if (sameFile(resolved, path.join(srcRoot, 'core/store.js'))
    || sameFile(resolved, path.join(srcRoot, 'core/store.ts'))) return { upstream: 'core/store' };
  const rel = path.relative(modulesRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const basename = path.basename(resolved);
  if (INDEX_FILE.test(basename)) return { upstream: 'barrel' };
  const segs = rel.split(path.sep);
  // 域内只放行 persistence-types 与 persistence/ 纯 helper；其余一律按业务上层拒绝，
  // 不依赖 *.service.* 命名猜测（WorkUnitService 也可住 workunit-review.ts）。
  if (segs.length === 2 && PERSISTENCE_TYPES_FILE.test(segs[1])) return null;
  if (segs.length > 2 && segs[1] === 'persistence') return null;
  return { upstream: 'service' };
}

export default {
  meta: {
    type: 'problem',
    docs: { description: '跨模块只允许 import 对方模块根 index.ts 公共面（P2-c 模块边界）' },
    schema: [],
    messages: {
      deepImport:
        '禁止跨模块深路径 import "{{ specifier }}"：请改从模块根公共面 import（apps/api/src/modules/{{ module }}/index.ts）。公共面缺符号时在对方 index.ts 补导出。',
      persistenceUpstream:
        'persistence 不得反引 {{ upstream }}（"{{ specifier }}"）：依赖必须指向 shared/file-io、纯类型或私有 persistence helper。',
    },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename();
    function check(node, specifier) {
      const hit = findDeepModuleImport(filename, specifier);
      if (hit) {
        context.report({ node, messageId: 'deepImport', data: { specifier, module: hit.module } });
        return;
      }
      const upstream = findPersistenceUpstreamImport(filename, specifier);
      if (upstream) context.report({ node, messageId: 'persistenceUpstream', data: { specifier, upstream: upstream.upstream } });
    }
    return {
      ImportDeclaration(node) { check(node, node.source.value); },
      ExportNamedDeclaration(node) { if (node.source) check(node, node.source.value); },
      ExportAllDeclaration(node) { check(node, node.source.value); },
      ImportExpression(node) { if (node.source.type === 'Literal') check(node, node.source.value); },
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require'
          && node.arguments.length === 1 && node.arguments[0].type === 'Literal') {
          check(node, node.arguments[0].value);
        }
      },
    };
  },
};
