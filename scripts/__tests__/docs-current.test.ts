import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../..');

function read(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), 'utf-8');
}

function currentMarkdownFiles(): string[] {
  return execFileSync('git', ['ls-files', '*.md'], { cwd: ROOT, encoding: 'utf-8' })
    .trim()
    .split('\n')
    .filter(Boolean)
    .filter((file) => existsSync(path.join(ROOT, file)))
    .filter((file) => {
      if (
        file.startsWith('.studio/legacy-sdd/')
        || file.startsWith('docs/_archive/')
        || file.startsWith('docs/_historical/')
        || file.startsWith('docs/plans/_archive/')
      ) return false;
      if (file.startsWith('docs/plans/') && file !== 'docs/plans/README.md') {
        return /^status:\s*active\s*$/m.test(read(file));
      }
      return true;
    });
}

describe('现行文档正本与状态', () => {
  it('公共能力清单只有根 CAPABILITIES.md', () => {
    expect(existsSync(path.join(ROOT, 'CAPABILITIES.md'))).toBe(true);
    expect(existsSync(path.join(ROOT, 'apps/api/CAPABILITIES.md'))).toBe(false);
  });

  it('目标架构把 contract parity 测试标为 #685 已退役的迁移期机制', () => {
    const architecture = read('docs/architecture/target-architecture.md');
    expect(architecture).toContain('contract 编译期类型互锚');
    expect(architecture).toMatch(/parity 测试[^\n]*#685[^\n]*已退役/);
    expect(architecture).not.toContain('contract 各域 parity 测试');
  });

  it('旧决策注册表逐条保留原始回链并标为 historical 或 superseded', () => {
    const registry = read('docs/adr/decisions.md');
    const rows = registry.split('\n').filter((line) => /^\| \[D-00[1-8]\]\(/.test(line));
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row).toMatch(/\| (?:historical|superseded) \|/);
      expect(row).toContain('https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L');
      expect(row).toMatch(/\]\((?!https?:)[^)]+\)/);
    }
  });
});

describe('现行 Markdown 相对链接', () => {
  it('全部指向存在的仓内文件', () => {
    const broken: string[] = [];
    for (const file of currentMarkdownFiles()) {
      const content = read(file);
      for (const match of content.matchAll(/(?<!!)\[[^\]]*\]\(([^)]+)\)/g)) {
        let target = match[1].trim().replace(/^<|>$/g, '');
        if (!target || /^(?:[a-z]+:|#|\/)/i.test(target)) continue;
        target = target.split(/\s+/)[0].split('#')[0].split('?')[0];
        if (!target) continue;
        const resolved = path.resolve(path.dirname(path.join(ROOT, file)), decodeURIComponent(target));
        if (!existsSync(resolved)) broken.push(`${file}: ${match[1]}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
