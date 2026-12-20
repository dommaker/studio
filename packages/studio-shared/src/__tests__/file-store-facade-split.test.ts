/**
 * #681 结构测试：FileStore 组合化（继承链 → 组合）防漂移网。
 * #773 起 FileStore 只保留通用 IO/Docs，本测试固定最终公共方法与精确 value exports。
 */
import { describe, expect, it } from 'vitest';
import * as fsModule from '../file-store';
import { FileStore } from '../file-store';
import { FileStoreBase } from '../file-store/file-store-base';
import { CachedFileIo } from '../file-store/file-store-cached';
import { DocsStore } from '../file-store/file-store-docs';

const BASELINE_PUBLIC_METHODS = [
  'appendChangelog', 'appendJsonl', 'appendJsonlBatch', 'buildIndex',
  'deleteDoc', 'getDataDir', 'listDocs', 'listJsonInDir',
  'readDoc', 'readDocWithMtime', 'readJson', 'readJsonUncached', 'readJsonl', 'readdir',
  'withLock', 'writeDoc', 'writeJson', 'writeJsonl',
];

const BASELINE_EXPORTS = [
  'FileStore', 'LockTimeoutError', 'parseFrontmatter', 'serializeFrontmatter',
];

describe('file-store 组合化（#681 P1-1）', () => {
  it('① 组合件类存在且为 function', () => {
    for (const cls of [FileStoreBase, CachedFileIo, DocsStore]) {
      expect(typeof cls).toBe('function');
    }
  });

  it('② 组合结构：FileStore 不继承任何域类（原型直挂 Object.prototype）', () => {
    expect(Object.getPrototypeOf(FileStore.prototype)).toBe(Object.prototype);
    expect(FileStore.prototype).not.toBeInstanceOf(FileStoreBase);
  });

  it('③ FileStore 公共方法面 == 当前基线（自有属性逐方法委托）', () => {
    const names = Object.getOwnPropertyNames(FileStore.prototype)
      .filter(n => n !== 'constructor');
    expect(names.sort()).toEqual(BASELINE_PUBLIC_METHODS);
  });

  it('④ ./file-store 模块 value exports == 当前精确基线', () => {
    expect(Object.keys(fsModule).sort()).toEqual(BASELINE_EXPORTS);
  });
});
