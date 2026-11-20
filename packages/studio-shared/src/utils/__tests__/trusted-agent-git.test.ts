import { describe, expect, it } from 'vitest';
import { trustedAgentGitArgs, trustedAgentGitEnv } from '../trusted-agent-git';

describe('trusted Agent Git policy', () => {
  it('prepends fixed non-interactive overrides without mutating caller argv', () => {
    const args = ['-C', '/repo', 'merge', '--no-ff', 'task/wu-1'];
    const result = trustedAgentGitArgs(args);

    expect(args).toEqual(['-C', '/repo', 'merge', '--no-ff', 'task/wu-1']);
    expect(result.slice(-args.length)).toEqual(args);
    expect(result).toContain('--no-optional-locks');
    expect(result).toContain('--no-pager');
    for (const [key, value] of [
      ['core.hooksPath', '/dev/null'],
      ['core.fsmonitor', 'false'],
      ['gc.auto', '0'],
      ['credential.helper', ''],
      ['commit.gpgSign', 'false'],
    ]) {
      const index = result.findIndex((entry, i) => entry === '-c' && result[i + 1] === `${key}=${value}`);
      expect(index, key).toBeGreaterThanOrEqual(0);
    }
    expect(trustedAgentGitArgs(['-C', '/repo', 'diff']).slice(-2)).toEqual(['--no-ext-diff', '--no-textconv']);
  });

  it('isolates inherited Git config and helper environment', () => {
    const env = trustedAgentGitEnv({
      PATH: '/usr/bin',
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/untrusted'",
      GIT_EXTERNAL_DIFF: '/tmp/untrusted-diff',
      GIT_EDITOR: '/tmp/untrusted-editor',
    });

    expect(env.PATH).toBe('/usr/bin');
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(env.GIT_EXTERNAL_DIFF).toBeUndefined();
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(env.GIT_EDITOR).toBe('false');
    expect(env.GIT_SEQUENCE_EDITOR).toBe('false');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });
});
