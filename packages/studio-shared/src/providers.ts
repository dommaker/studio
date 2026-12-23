/**
 * Provider Registry — single source of truth for agent CLI providers (F4)
 *
 * Built-ins: claude, kimi, codex, opencode (openclaw kept as config-only legacy).
 * Users can override/extend definitions via `~/.studio/providers.json`
 * (deep-merged over built-ins; missing or malformed file is tolerated).
 *
 * Flag verification status (this machine, 2026-07):
 *   claude 2.1.80, kimi 0.27.0, codex-cli 0.144.4, opencode 1.18.3 — all verified
 *   against `<bin> --help` / official docs. openclaw flags are UNVERIFIED (not
 *   installed here); they follow the pre-F4 hardcoded adapter.
 *   codex 安全基线 `-c` 覆盖（CODEX_SAFETY_CONFIG_ARGS）：codex-cli 0.154.0 实测
 *   （沙箱隔离/默认断网/env core 白名单均本机验证，2026-09-22）。
 *
 * Node-only module (reads fs) — exported via '@dommaker/studio-shared/node'.
 */

import fs from 'node:fs';
import { studioPath } from './config/studio-dir';

/** Built-in provider ids scanned by default */
export type BuiltinProviderId = 'claude' | 'kimi' | 'codex' | 'opencode';
/** Provider id: a built-in, 'openclaw' (legacy, config-only), or any user-defined id from providers.json */
export type ProviderId = BuiltinProviderId | 'openclaw' | (string & {});

/**
 * Spawn-args template for non-interactive task execution.
 * Placeholders substituted at build time: {outputFormat}, {sessionId}.
 */
export interface ProviderSpawnTemplate {
  /** Argv for one-shot non-interactive execution (print/output mode) */
  baseArgs: string[];
  /** Output format used when the caller does not specify one */
  defaultOutputFormat: string;
  /** Maps common format names to provider-specific values (e.g. opencode: stream-json → json) */
  outputFormatMap?: Record<string, string>;
  /** Full argv REPLACING baseArgs when sessionId is set (subcommand-style resume, e.g. codex) */
  resumeArgs?: string[];
  /** Flag appended with the session id value when sessionId is set (claude/kimi/opencode style) */
  sessionIdFlag?: string;
  /** Flag appended with the model value when model is set */
  modelFlag?: string;
  /** Flag appended with the max-turns value when maxTurns is set */
  maxTurnsFlag?: string;
  /** Flag appended with the output format — only when the caller explicitly sets outputFormat */
  outputFormatFlag?: string;
  /** true: prompt is delivered via stdin */
  promptViaStdin: boolean;
  /** Prompt delivered as this flag's value (e.g. kimi --prompt <prompt>) */
  promptFlag?: string;
  /** Prompt appended as positional argument (e.g. codex exec [PROMPT], opencode run [message..]) */
  promptPositional?: boolean;
  /**
   * #565: baseArgs/resumeArgs 中允许被能力探测剔除的 flag。
   * 探测到目标 CLI 不认识（help 输出无此 flag）时由 cli-adapter 过滤；
   * 只标非核心协议 flag（缺了只是功能降级，不是直接不可用）。
   */
  conditionalFlags?: string[];
}

export interface ProviderDefinition {
  /** Provider id (registry key) */
  id: string;
  /** Human-readable name */
  displayName: string;
  /** Binary names to probe with `which`, first hit wins */
  binaries: string[];
  /** Args for the version command used by cli-scanner (`<binary> <versionArgs>`) */
  versionArgs: string[];
  /** Args for the AgentLoop health probe (`<binary> <healthProbeArgs>`) */
  healthProbeArgs: string[];
  /**
   * #565: 能力探测命令（`<binary> <helpArgs>`），解析输出中的 flag 集合。
   * 不声明则不探测、不过滤 conditionalFlags。codex 的 flag 在子命令上 → ['exec', '--help']。
   */
  capabilityProbe?: {
    helpArgs: string[];
  };
  /**
   * #565: 登录态探测命令（`<binary> <args>`）。三态判定：
   * exit 0 且输出不命中 notLoggedInPatterns → ok；命中模式或非零 exit → failed；
   * 未声明 authProbe / 探测自身出错（spawn 失败、超时）→ unknown（不猜配置目录）。
   * 只声明实测可靠的命令；没有可靠手段就不声明、恒 unknown。
   */
  authProbe?: {
    args: string[];
    timeoutMs?: number;
    /** 输出命中任一模式（正则串）= 未登录 */
    notLoggedInPatterns?: string[];
    /** auth=failed 时给用户的修复提示（产品语言，不含内部环境信息） */
    authHint?: string;
  };
  /**
   * #574: 动态模型发现探测命令（`<binary> <args>`）+ 解析器 id。
   * 解析器实现见 model-probe.ts parseModelList：
   *   jsonModelSlugs = codex `debug models`（JSON，取 visibility==="list" 的 slug）
   *   jsonModelKeys  = kimi `provider list --json`（JSON，取 models 对象的键）
   *   lines          = opencode `models`（每行一个 provider/model）
   * 只声明实测可靠的命令；没有就不声明，恒走 fallbackModels（同 #565 authProbe 先例）。
   */
  listModels?: {
    args: string[];
    timeoutMs?: number;
    parser: 'jsonModelSlugs' | 'jsonModelKeys' | 'lines';
  };
  /**
   * #574: 静态兜底模型清单。探测失败/超时/解析为空或未声明 listModels 时展示，
   * 消费面须标注来源（live/fallback）。
   */
  fallbackModels?: string[];
  /** Include in the default `studio daemon start` scan list (default true) */
  scanDefault?: boolean;
  /** Non-interactive task execution template */
  spawn: ProviderSpawnTemplate;
  /** Extra env vars to set when spawning */
  env?: Record<string, string>;
  /** Free-form note (verification status, quirks) */
  notes?: string;
}

const COMMON_AGENT_ENV = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TERM', 'NO_COLOR',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
] as const;

/** Only credentials understood by the selected CLI/provider are eligible for spawn. */
const PROVIDER_ENV_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  claude: [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  ],
  kimi: ['KIMI_API_KEY', 'MOONSHOT_API_KEY', 'KIMI_BASE_URL', 'MOONSHOT_BASE_URL', 'KIMI_MODEL'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  opencode: [
    'OPENCODE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY', 'DEEPSEEK_API_KEY', 'MOONSHOT_API_KEY', 'OPENROUTER_API_KEY',
    'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'DEEPSEEK_BASE_URL', 'MOONSHOT_BASE_URL',
  ],
};

/**
 * Construct an Agent CLI environment from an explicit allowlist. Control-plane env and
 * caller-provided env never flow through implicitly. Provider credentials remain scoped
 * to the selected CLI; unknown/custom CLIs get no credential env by default.
 */
export function buildProviderSpawnEnv(
  provider: string,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...COMMON_AGENT_ENV, ...(PROVIDER_ENV_ALLOWLIST[provider] ?? [])]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

/** Parameters interpreted by buildArgsFromTemplate */
export interface ProviderSpawnParams {
  model?: string;
  outputFormat?: string;
  sessionId?: string;
  maxTurns?: number;
  prompt?: string;
  extraArgs?: string[];
}

/**
 * codex 安全基线 `-c` 配置覆盖（0.154.0 实测生效，键名对照官方 config reference）：
 *   - sandbox_mode=workspace-write：写隔离到工作目录（/etc、$HOME 只读实测），
 *     `.git`/`.codex` 递归只读保护；exec/resume 均接受 `-c`（resume 无 `-s` flag）。
 *   - network_access=true：只放开 Codex 内层网络；SEC-05 外层 bwrap/egress broker
 *     仍按 host+port 限流，任意直连与未允许目的地在内层之外被拒绝。
 *   - writable_roots 补包管理器缓存/全局目录：否则沙箱内 pnpm/npm install 写 store
 *     即 EROFS，开网络装依赖成空话。`$HOME` 由 shell 展开（本模板消费方 buildSessionCommand
 *     拼 shell 命令串，与 promptArg 的 "$(cat ...)" 同先例）；`\"` 转义保证经 shell 后
 *     codex 收到合法 TOML。
 *   - SEC-05 起不再另设 shell_environment_policy.inherit=core：外层 spawn env 已是
 *     全 provider 显式 allowlist，内层重复过滤只会剥掉 egress broker 所需代理变量。
 */
export const CODEX_SAFETY_CONFIG_ARGS: string[] = [
  '-c', `'sandbox_mode="workspace-write"'`,
  '-c', 'sandbox_workspace_write.network_access=true',
  '-c', `"sandbox_workspace_write.writable_roots=[\\"$HOME/.npm\\",\\"$HOME/.cache\\",\\"$HOME/.local/share/pnpm\\",\\"$HOME/.pnpm-store\\"]"`,
];

/**
 * Built-in provider definitions.
 * claude args MUST stay byte-identical to the pre-F4 hardcoded adapter (regression risk).
 */
export const BUILTIN_PROVIDERS: Record<string, ProviderDefinition> = {
  claude: {
    id: 'claude',
    displayName: 'Claude Code',
    binaries: ['claude'],
    versionArgs: ['--version'],
    healthProbeArgs: ['--version'],
    spawn: {
      // Verified against claude 2.1.80. Model is selected via env (ANTHROPIC_MODEL), not a CLI flag.
      // Claude Code 2.1.302+ 的 -p 从 Manual 开始，不再采用项目/用户 .claude/settings*.json 的
      // permissions.defaultMode。worktree 的权限基线原本就是 bypassPermissions，外层另有 bwrap
      // 与环境过滤；非交互模式必须用 flag 显式带出，不能用 settings 代替。
      baseArgs: ['--print', '--output-format', '{outputFormat}', '--verbose', '--permission-mode', 'bypassPermissions'],
      defaultOutputFormat: 'stream-json',
      sessionIdFlag: '--session-id',
      maxTurnsFlag: '--max-turns',
      promptViaStdin: true,
    },
    // #565（2.1.273 实测）：`claude auth status` 输出 JSON，loggedIn 字段即登录态
    authProbe: {
      args: ['auth', 'status'],
      notLoggedInPatterns: ['"loggedIn"\\s*:\\s*false'],
      authHint: '运行 claude login 重新登录',
    },
    // #574：不声明 listModels —— 2.1.273 实测 help 无模型列表子命令
    // （模型经 env/alias 选择）。fallback 用 --help 文档化 alias（2026-09-16 实测）。
    fallbackModels: ['opus', 'sonnet'],
  },
  kimi: {
    id: 'kimi',
    displayName: 'Kimi Code',
    binaries: ['kimi'],
    versionArgs: ['--version'],
    healthProbeArgs: ['--version'],
    spawn: {
      // Verified against kimi 0.27.0 --help + official docs: -p/--prompt is the only
      // non-interactive input (no stdin prompt mode); --session <id> resumes a session;
      // --output-format stream-json requires --prompt. No max-turns equivalent.
      baseArgs: ['--output-format', '{outputFormat}'],
      defaultOutputFormat: 'stream-json',
      sessionIdFlag: '--session',
      modelFlag: '--model',
      promptViaStdin: false,
      promptFlag: '--prompt',
    },
    // #565：不声明 authProbe —— 0.38.0 实测 `kimi login` 无 status 子命令，
    // 无可靠登录态探测手段 → 恒 unknown（不猜配置目录）。
    // #574（0.38.0 实测）：`kimi provider list --json` 输出 JSON，
    // models 对象的键即模型 alias（kimi-code/kimi-for-coding 等 4 个）
    listModels: { args: ['provider', 'list', '--json'], parser: 'jsonModelKeys' },
    fallbackModels: [
      'kimi-code/kimi-for-coding',
      'kimi-code/kimi-for-coding-highspeed',
      'kimi-code/k3',
      'kimi-code/k3-256k',
    ],
  },
  codex: {
    id: 'codex',
    displayName: 'Codex CLI',
    binaries: ['codex'],
    versionArgs: ['--version'],
    healthProbeArgs: ['--version'],
    spawn: {
      // Verified against codex-cli 0.144.4: `codex exec` runs non-interactively and reads
      // the prompt from stdin when no positional PROMPT is given; --json emits JSONL events.
      // Session continuation is the `exec resume <id>` subcommand, not a flag.
      // No max-turns equivalent.
      // #147（0.147.0 实测）：非 managed command hook 需先 review+trust 才运行，exec
      // 无人值守下未信任一律跳过 → project hooks.json 不生效；--dangerously-bypass-hook-trust
      // 面向"已自行审查 hook 来源的自动化"（studio 即此：propagateHarnessConfig 生成并校验）
      // 才在非交互下执行 hooks。0.147.0 本机实证：加 flag 后 SessionStart hook 运行。
      // CODEX_SAFETY_CONFIG_ARGS：workspace-write 沙箱 + 显式开网 + shell env 白名单
      // （0.154.0 实测，见常量定义注释）。注意 providers.json 用户覆盖 baseArgs/resumeArgs
      // 是整数组替换——覆盖即同时接管安全基线。
      baseArgs: ['exec', '--json', '--dangerously-bypass-hook-trust', ...CODEX_SAFETY_CONFIG_ARGS],
      defaultOutputFormat: 'stream-json',
      resumeArgs: ['exec', 'resume', '{sessionId}', '--json', '--dangerously-bypass-hook-trust', ...CODEX_SAFETY_CONFIG_ARGS],
      modelFlag: '--model',
      promptViaStdin: true,
      promptPositional: true,
      // #565: hook-trust flag 是 0.147.0 才引入的能力增强项（非核心协议 flag），
      // 旧版本 codex 不认识时由能力探测剔除，避免 spawn 后 unknown option 报错。
      conditionalFlags: ['--dangerously-bypass-hook-trust'],
    },
    // #565: codex 的 exec flag 在子命令 help 上（0.147.0 实测含 --dangerously-bypass-hook-trust）
    capabilityProbe: { helpArgs: ['exec', '--help'] },
    // #565（0.147.0 实测）：`codex login status` 未登录 exit 1 + 输出 "Not logged in"
    authProbe: {
      args: ['login', 'status'],
      notLoggedInPatterns: ['Not logged in'],
      authHint: '运行 codex login 登录',
    },
    // #574（0.147.0 实测）：`codex debug models` stdout 输出模型目录 JSON
    // （WARNING 走 stderr 不污染 stdout），取 visibility==="list" 的 slug
    listModels: { args: ['debug', 'models'], parser: 'jsonModelSlugs' },
    // 兜底 = 0.147.0 实测可见模型（gpt-5.4/5.4-mini/codex-auto-review 为 visibility=hide，不收）
    fallbackModels: ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.2'],
  },
  opencode: {
    id: 'opencode',
    displayName: 'OpenCode',
    binaries: ['opencode'],
    versionArgs: ['--version'],
    healthProbeArgs: ['--version'],
    spawn: {
      // Verified against opencode 1.18.3: `opencode run [message..]` runs non-interactively,
      // --format json emits raw JSON events, -s/--session <id> continues a session.
      // No max-turns / add-dir equivalent.
      baseArgs: ['run', '--format', '{outputFormat}'],
      defaultOutputFormat: 'json',
      outputFormatMap: { 'stream-json': 'json', json: 'json', text: 'default' },
      sessionIdFlag: '--session',
      modelFlag: '--model',
      promptViaStdin: false,
      promptPositional: true,
    },
    // #565：不声明 authProbe —— 1.18.18 实测 `opencode auth list` 把 env 凭证
    // （OPENAI_API_KEY 等）与登录态混在一起，无可靠判定 → 恒 unknown。
    // #574（1.18.18 实测）：`opencode models` 每行输出一个 provider/model
    // （全目录，含未登录 provider 的模型，原样展示）
    listModels: { args: ['models'], parser: 'lines' },
    fallbackModels: ['opencode/big-pickle'],
  },
  openclaw: {
    id: 'openclaw',
    displayName: 'OpenClaw',
    binaries: ['openclaw'],
    versionArgs: ['--version'],
    healthProbeArgs: ['--version'],
    // F4: dropped from the default scan list — add back via ~/.studio/providers.json
    // ("openclaw": { "scanDefault": true })
    scanDefault: false,
    spawn: {
      // UNVERIFIED — openclaw is not installed on the dev machine; flags follow the
      // pre-F4 hardcoded adapter.
      baseArgs: [],
      defaultOutputFormat: 'stream-json',
      modelFlag: '--model',
      sessionIdFlag: '--session',
      maxTurnsFlag: '--max-turns',
      promptViaStdin: true,
    },
  },
};

/** Fallback for provider ids not present in the registry (binary = the id itself) */
export const GENERIC_PROVIDER_DEFINITION: ProviderDefinition = {
  id: 'generic',
  displayName: 'Generic CLI',
  binaries: [],
  versionArgs: ['--version'],
  healthProbeArgs: ['--version'],
  spawn: {
    baseArgs: [],
    defaultOutputFormat: 'stream-json',
    outputFormatFlag: '--output-format',
    modelFlag: '--model',
    sessionIdFlag: '--session-id',
    maxTurnsFlag: '--max-turns',
    promptViaStdin: true,
  },
};

/** Default user override file: ~/.studio/providers.json */
export function getDefaultProvidersConfigPath(): string {
  return studioPath('providers.json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deep merge: plain objects merge recursively, arrays/scalars are replaced. */
function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = key in result ? deepMerge(result[key], value) : value;
  }
  return result as T;
}

const registryCache = new Map<string, Record<string, ProviderDefinition>>();

/**
 * Load the provider registry: built-ins deep-merged with ~/.studio/providers.json.
 * Accepts either `{ "providers": { ... } }` or a bare `{ "<id>": { ... } }` map.
 * Missing or malformed file is tolerated (built-ins only). Results are cached per path.
 */
export function loadProviderRegistry(configPath?: string): Record<string, ProviderDefinition> {
  const p = configPath ?? getDefaultProvidersConfigPath();
  const cached = registryCache.get(p);
  if (cached) return cached;

  const registry: Record<string, ProviderDefinition> = { ...BUILTIN_PROVIDERS };
  try {
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, 'utf-8')) as unknown;
      const overrides = (isPlainObject(raw) && isPlainObject(raw.providers) ? raw.providers : raw) as unknown;
      if (isPlainObject(overrides)) {
        for (const [id, def] of Object.entries(overrides)) {
          const base: ProviderDefinition = registry[id] ?? ({ id } as ProviderDefinition);
          registry[id] = deepMerge(base, def);
          registry[id].id = id;
        }
      }
    }
  } catch {
    // Tolerate unreadable/malformed config — fall back to built-ins
  }

  registryCache.set(p, registry);
  return registry;
}

/** Test hook: drop cached registries so config-file changes are picked up. */
export function resetProviderRegistryCache(): void {
  registryCache.clear();
}

/** Look up a provider definition; undefined when the id is not in the registry. */
export function getProviderDefinition(id: string, configPath?: string): ProviderDefinition | undefined {
  return loadProviderRegistry(configPath)[id];
}

/**
 * Resolve a provider definition, falling back to the generic template
 * (binary = the id itself) for ids not present in the registry.
 */
export function resolveProviderDefinition(id: string, configPath?: string): ProviderDefinition {
  const def = getProviderDefinition(id, configPath);
  if (def) return def;
  return { ...GENERIC_PROVIDER_DEFINITION, id, displayName: id, binaries: [id] };
}

/** Provider ids included in the default CLI scan (scanDefault !== false). */
export function listScanProviders(configPath?: string): string[] {
  return Object.values(loadProviderRegistry(configPath))
    .filter(def => def.scanDefault !== false)
    .map(def => def.id);
}

/** Health probe command line for AgentLoop startup checks, e.g. `claude --version`. */
export function buildHealthProbeCommand(id: string, configPath?: string): string {
  const def = resolveProviderDefinition(id, configPath);
  return [def.binaries[0], ...def.healthProbeArgs].join(' ');
}

/**
 * Interpret a provider's spawn template for the given params.
 * Returns the argv and whether the prompt should be delivered via stdin.
 */
export function buildArgsFromTemplate(
  def: ProviderDefinition,
  params: ProviderSpawnParams,
): { args: string[]; promptViaStdin: boolean } {
  const t = def.spawn;
  const format = params.outputFormat ?? t.defaultOutputFormat;
  const mappedFormat = t.outputFormatMap?.[format] ?? format;
  const substitute = (argv: string[]): string[] => argv.map(a => a
    .split('{outputFormat}').join(mappedFormat)
    .split('{sessionId}').join(params.sessionId ?? ''));

  let args: string[];
  if (params.sessionId && t.resumeArgs) {
    args = substitute(t.resumeArgs);
  } else {
    args = substitute(t.baseArgs);
    if (params.sessionId && t.sessionIdFlag) {
      args.push(t.sessionIdFlag, params.sessionId);
    }
  }
  if (params.outputFormat !== undefined && t.outputFormatFlag) {
    args.push(t.outputFormatFlag, mappedFormat);
  }
  if (params.model && t.modelFlag) {
    args.push(t.modelFlag, params.model);
  }
  if (params.maxTurns && t.maxTurnsFlag) {
    args.push(t.maxTurnsFlag, String(params.maxTurns));
  }
  if (params.extraArgs) {
    args.push(...params.extraArgs);
  }

  let promptViaStdin = t.promptViaStdin;
  if (params.prompt) {
    if (t.promptFlag) {
      args.push(t.promptFlag, params.prompt);
      promptViaStdin = false;
    } else if (t.promptPositional || !t.promptViaStdin) {
      args.push(params.prompt);
      promptViaStdin = false;
    }
  }

  return { args, promptViaStdin };
}
