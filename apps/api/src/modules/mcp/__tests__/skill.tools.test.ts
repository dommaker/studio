/**
 * skill.tools 单元测试（T3 拆分新增，pre-commit TDD 门禁）。
 *
 * 覆盖 loadSkill 的统一 service 加载、事件参数透传与未命中分支。
 * skillLoaderService 动态 import 被 mock；MCP 层不直接发射 skill_used。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockLoadSkill = vi.fn();
const mockWriteStudioEvent = vi.fn().mockResolvedValue(true);

vi.mock('../../skills/skill-loader.js', () => ({
  skillLoaderService: { loadSkill: mockLoadSkill },
}));

vi.mock('@dommaker/studio-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/studio-shared')>();
  return { ...actual, writeStudioEvent: mockWriteStudioEvent };
});

import { skillTools } from '../skill.tools.js';

const loadSkill = skillTools[0];

describe('skill.tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('仅导出 loadSkill，schema required=[skillName]', () => {
    expect(skillTools.map(t => t.name)).toEqual(['loadSkill']);
    expect(loadSkill.inputSchema.required).toEqual(['skillName']);
  });

  it('统一经 service 加载并返回 source=file', async () => {
    mockLoadSkill.mockResolvedValue({ prompt: 'file prompt' });
    const result = await loadSkill.handler({ skillName: 'custom' });
    expect(mockLoadSkill).toHaveBeenCalledWith({
      sessionId: expect.stringMatching(/^mcp-\d+$/),
      skillName: 'custom',
      channel: 'loadSkill',
    });
    expect(result).toEqual({ skillName: 'custom', content: 'file prompt', source: 'file' });
  });

  it('service 未命中 → 返回 not found 且不发射 skill_used', async () => {
    mockLoadSkill.mockResolvedValue(null);
    const result = await loadSkill.handler({ skillName: 'ghost' });
    expect(result).toEqual({ skillName: 'ghost', error: 'Skill "ghost" not found' });
    expect(mockWriteStudioEvent).not.toHaveBeenCalled();
  });

  it('#172: 透传 workUnitId 与 loadSkill channel 到 service', async () => {
    mockLoadSkill.mockResolvedValue({ prompt: 'file prompt' });
    await loadSkill.handler({ skillName: 'custom', workUnitId: 'wu-42' });
    expect(mockLoadSkill).toHaveBeenCalledWith(expect.objectContaining({
      skillName: 'custom',
      workUnitId: 'wu-42',
      channel: 'loadSkill',
    }));
  });

  it('成功路径不在 MCP 层重复发射（顶层事件仅由 skill-loader.ts 发射）', async () => {
    mockLoadSkill.mockResolvedValue({ prompt: 'file prompt' });
    await loadSkill.handler({ skillName: 'custom' });
    expect(mockWriteStudioEvent).not.toHaveBeenCalled();
  });

  it('同名 skill 连续调用不读包级旧 Map，每次经 service 取当前正文', async () => {
    const previousSkillsDir = process.env.SKILLS_DIR;
    const testSkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-tools-test-'));
    try {
      process.env.SKILLS_DIR = testSkillsDir;
      const skillDir = path.join(testSkillsDir, 'same-skill');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---
name: same-skill
description: "cache regression"
status: published
---
map-v1`);

      // 先污染旧包级 Map：若 MCP 恢复 getFullPrompt 首段，本用例会返回 map-v1。
      const { skillLoader } = await import('@dommaker/studio-skill');
      expect(skillLoader.loadSingle('same-skill')?.prompt).toContain('map-v1');
      mockLoadSkill
        .mockResolvedValueOnce({ prompt: 'disk-v2' })
        .mockResolvedValueOnce({ prompt: 'disk-v3' });

      const first = await loadSkill.handler({ skillName: 'same-skill' });
      const second = await loadSkill.handler({ skillName: 'same-skill' });

      expect(first).toEqual({ skillName: 'same-skill', content: 'disk-v2', source: 'file' });
      expect(second).toEqual({ skillName: 'same-skill', content: 'disk-v3', source: 'file' });
      expect(mockLoadSkill).toHaveBeenCalledTimes(2);
    } finally {
      if (previousSkillsDir === undefined) delete process.env.SKILLS_DIR;
      else process.env.SKILLS_DIR = previousSkillsDir;
      fs.rmSync(testSkillsDir, { recursive: true, force: true });
    }
  });
});
