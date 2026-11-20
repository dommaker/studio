import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

describe('public npm manifest', () => {
  it('publishes explicitly to the public npm registry', () => {
    expect(manifest.publishConfig).toMatchObject({
      access: 'public',
      registry: 'https://registry.npmjs.org',
    });
  });

  it('exposes an explicit ESM launcher and only runtime artifacts', () => {
    expect(manifest.bin).toEqual({ studio: './bin/studio.mjs' });
    expect(manifest.files).toEqual(['bin/studio.mjs', 'dist-npm']);
  });

  it('does not run repository synchronization for consumers', () => {
    expect(manifest.scripts.postinstall).toBeUndefined();
    expect(manifest.scripts.prepare).toBe('node scripts/harness-sync.js');
  });

  it('does not expose local deployment operations in public scripts', () => {
    expect(manifest.scripts['=== 生产环境 ===']).toBeUndefined();
  });
});
