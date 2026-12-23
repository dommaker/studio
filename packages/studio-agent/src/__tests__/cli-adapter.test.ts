import { describe, it, expect } from 'vitest';
import { CODEX_SAFETY_CONFIG_ARGS } from '@dommaker/studio-shared/node';
import { buildSpawnArgs } from '../cli-adapter.js';

describe('buildSpawnArgs', () => {
  describe('claude provider', () => {
    it('returns claude command', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test' });
      expect(result.command).toBe('claude');
    });

    it('includes --print, --output-format, stream-json by default', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test' });
      expect(result.args).toContain('--print');
      expect(result.args).toContain('--output-format');
      expect(result.args).toContain('stream-json');
    });

    it('includes --session-id when sessionId is provided', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test', sessionId: 'sess-123' });
      expect(result.args).toContain('--session-id');
      expect(result.args).toContain('sess-123');
    });

    it('includes --max-turns when maxTurns is provided', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test', maxTurns: 50 });
      expect(result.args).toContain('--max-turns');
      expect(result.args).toContain('50');
    });

    it('omits --session-id when sessionId is undefined', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test' });
      expect(result.args).not.toContain('--session-id');
    });

    it('omits --max-turns when maxTurns is undefined', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test' });
      expect(result.args).not.toContain('--max-turns');
    });

    it('显式带 --permission-mode bypassPermissions；-p 2.1.302+ 不采用 settings defaultMode，resume 也一样', () => {
      const fresh = buildSpawnArgs('claude', { worktreeDir: '/tmp/test' });
      expect(fresh.args[fresh.args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
      const resumed = buildSpawnArgs('claude', { worktreeDir: '/tmp/test', sessionId: 'sess-123', sessionResume: true });
      expect(resumed.args[resumed.args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    });
  });

  describe('sessionResume (fix/guard-and-resume)', () => {
    it('claude: resume uses --resume instead of --session-id', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test', sessionId: 'sess-123', sessionResume: true });
      expect(result.args).toContain('--resume');
      expect(result.args).toContain('sess-123');
      expect(result.args).not.toContain('--session-id');
      // baseArgs 保留（--print/--output-format/--verbose）
      expect(result.args).toContain('--print');
      expect(result.args).toContain('stream-json');
    });

    it('claude: resume keeps --max-turns', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test', sessionId: 'sess-123', sessionResume: true, maxTurns: 50 });
      expect(result.args).toContain('--resume');
      expect(result.args).toContain('--max-turns');
      expect(result.args).toContain('50');
    });

    it('claude: sessionResume without sessionId stays flag-free (新建行为不变)', () => {
      const result = buildSpawnArgs('claude', { worktreeDir: '/tmp/test', sessionResume: true });
      expect(result.args).not.toContain('--resume');
      expect(result.args).not.toContain('--session-id');
    });

    it('kimi: resume 按 CLI 真实会话号传 --session <id>（#639 方向 D；0.29.0 实测未知 id 报 Session not found → #94 降级兜底）', () => {
      const result = buildSpawnArgs('kimi', { worktreeDir: '/tmp/test', sessionId: 'session_6bc14e1d', sessionResume: true });
      expect(result.args).toEqual(['--output-format', 'stream-json', '--session', 'session_6bc14e1d']);
    });

    it('codex: resume 按 CLI 真实会话号走 exec resume <id>（#639 方向 D，取代 exec resume --last）', () => {
      const result = buildSpawnArgs('codex', { worktreeDir: '/tmp/test', sessionId: '019ffaa8-a378-79e2-af4f-f618e93d4442', sessionResume: true });
      expect(result.args).toEqual(['exec', 'resume', '019ffaa8-a378-79e2-af4f-f618e93d4442', '--json', '--dangerously-bypass-hook-trust', ...CODEX_SAFETY_CONFIG_ARGS]);
    });

    it('opencode: resume 按 CLI 真实会话号传 --session <id>（#639 方向 D；1.18.32 实测按 id 续用成功）', () => {
      const result = buildSpawnArgs('opencode', { worktreeDir: '/tmp/test', sessionId: 'ses_0058', sessionResume: true });
      expect(result.args).toEqual(['run', '--format', 'json', '--session', 'ses_0058']);
    });
  });

  describe('codex provider', () => {
    it('returns codex command', () => {
      const result = buildSpawnArgs('codex', { worktreeDir: '/tmp/test' });
      expect(result.command).toBe('codex');
    });

    it('uses exec --json --dangerously-bypass-hook-trust for non-interactive runs（#147 trust 门）+ 安全基线 -c 覆盖', () => {
      const result = buildSpawnArgs('codex', { worktreeDir: '/tmp/test' });
      expect(result.args).toEqual(['exec', '--json', '--dangerously-bypass-hook-trust', ...CODEX_SAFETY_CONFIG_ARGS]);
    });

    it('新建时丢弃 sessionId（exec resume 是续用语义，未知 id 会报错）', () => {
      const result = buildSpawnArgs('codex', { worktreeDir: '/tmp/test', sessionId: 'sess-123' });
      expect(result.args).toEqual(['exec', '--json', '--dangerously-bypass-hook-trust', ...CODEX_SAFETY_CONFIG_ARGS]);
    });
  });

  describe('kimi provider', () => {
    it('returns kimi command', () => {
      const result = buildSpawnArgs('kimi', { worktreeDir: '/tmp/test' });
      expect(result.command).toBe('kimi');
    });

    it('uses --output-format stream-json; 新建丢弃 sessionId（--session 为续用语义，0.29.0 实测未知 id 报错）', () => {
      const result = buildSpawnArgs('kimi', { worktreeDir: '/tmp/test', sessionId: '01HZX' });
      expect(result.args).toEqual(['--output-format', 'stream-json']);
    });
  });

  describe('openclaw provider', () => {
    it('returns openclaw command', () => {
      const result = buildSpawnArgs('openclaw', { worktreeDir: '/tmp/test' });
      expect(result.command).toBe('openclaw');
    });

    it('uses --session flag for sessionId', () => {
      const result = buildSpawnArgs('openclaw', { worktreeDir: '/tmp/test', sessionId: 'sess-123' });
      expect(result.args).toContain('--session');
      expect(result.args).toContain('sess-123');
    });
  });

  describe('opencode provider', () => {
    it('returns opencode command', () => {
      const result = buildSpawnArgs('opencode', { worktreeDir: '/tmp/test' });
      expect(result.command).toBe('opencode');
    });

    it('uses run --format json for non-interactive runs', () => {
      const result = buildSpawnArgs('opencode', { worktreeDir: '/tmp/test' });
      expect(result.args).toEqual(['run', '--format', 'json']);
    });

    it('新建丢弃 sessionId（--session 为续用语义，1.18.4 实测未知 id 报 Session not found）', () => {
      const result = buildSpawnArgs('opencode', { worktreeDir: '/tmp/test', sessionId: 'sess-123' });
      expect(result.args).toEqual(['run', '--format', 'json']);
    });
  });

  describe('capability probe — conditionalFlags 过滤（#565 AC1/AC2）', () => {
    it('AC1: supportedFlags 不含 hook-trust 时从 baseArgs 剔除（安全基线 -c 覆盖非 conditional，保留）', () => {
      const result = buildSpawnArgs('codex', {
        worktreeDir: '/tmp/test',
        supportedFlags: new Set(['--json', '--model']),
      });
      expect(result.args).toEqual(['exec', '--json', ...CODEX_SAFETY_CONFIG_ARGS]);
    });

    it('AC1: supportedFlags 含 hook-trust 时保留', () => {
      const result = buildSpawnArgs('codex', {
        worktreeDir: '/tmp/test',
        supportedFlags: new Set(['--json', '--dangerously-bypass-hook-trust']),
      });
      expect(result.args).toEqual(['exec', '--json', '--dangerously-bypass-hook-trust', ...CODEX_SAFETY_CONFIG_ARGS]);
    });

    it('AC1: resume 路径（exec resume <id>）同样过滤', () => {
      const result = buildSpawnArgs('codex', {
        worktreeDir: '/tmp/test',
        sessionId: 'sess-123',
        sessionResume: true,
        supportedFlags: new Set(['--json']),
      });
      expect(result.args).toEqual(['exec', 'resume', 'sess-123', '--json', ...CODEX_SAFETY_CONFIG_ARGS]);
    });

    it('AC2: 不传 supportedFlags（探测失败 fail-open）argv 与现状逐字节一致', () => {
      const result = buildSpawnArgs('codex', { worktreeDir: '/tmp/test' });
      expect(result.args).toEqual(['exec', '--json', '--dangerously-bypass-hook-trust', ...CODEX_SAFETY_CONFIG_ARGS]);
    });

    it('无 conditionalFlags 的 provider 传 supportedFlags 不过滤任何 flag', () => {
      const result = buildSpawnArgs('claude', {
        worktreeDir: '/tmp/test',
        supportedFlags: new Set([]),
      });
      expect(result.args).toEqual(['--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions']);
    });
  });
});
