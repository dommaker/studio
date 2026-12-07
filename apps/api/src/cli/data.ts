// ── 数据域（2026-07-20 自 studio-cli.ts 按命令域拆分）──
// studio knowledge / channel / skill / env / mcp / harness
// ── API helper: all data commands call the HTTP API ──

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import { getCompanyId } from './shared.js';

const API_ORIGIN = `http://localhost:${process.env.PORT || 3001}`;
const API = `${API_ORIGIN}/api/v1`;
// 内部端点（无 auth，requireLocalhost）：/api/knowledge，不在 /api/v1 大门内
const KNOWLEDGE_INTERNAL = `${API_ORIGIN}/api/knowledge`;

async function apiGet(path: string) {
  const r = await fetch(`${API}${path}`);
  return r.json();
}

export async function apiCommand(resource: string, args: string[]) {
  const sub = args[0];
  const cid = getCompanyId();
  try {
    switch (sub) {
      case 'list': {
        const url = `/${resource}?companyId=${cid}&limit=20`;
        console.log(JSON.stringify(await apiGet(url), null, 2));
        break;
      }
      case 'status':
      case 'show': {
        const id = args[1];
        if (!id) { console.error(`Usage: studio ${resource} show <id>`); return; }
        console.log(JSON.stringify(await apiGet(`/${resource}/${id}`), null, 2));
        break;
      }
      case 'search': {
        const q = args[1] || '';
        console.log(JSON.stringify(await apiGet(`/${resource}?companyId=${cid}&search=${encodeURIComponent(q)}`), null, 2));
        break;
      }
      case 'queue':
        console.log(JSON.stringify(await apiGet(`/${resource}?companyId=${cid}&status=pending`), null, 2));
        break;
      default:
        console.log(`studio ${resource} <list|show|search>`);
    }
  } catch (e: any) {
    if (e?.cause?.code === 'ECONNREFUSED') {
      console.error('API server not running. Run: studio up');
    } else {
      console.error(`API error: ${e}`);
    }
  }
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--') && i + 1 < args.length) {
      flags[args[i].slice(2)] = args[++i];
    }
  }
  return flags;
}

/**
 * studio knowledge 入口：upsert / sync-status 走内部端点（harness#110 前置①，
 * 替代 harness 侧 knowledgeUpsert/knowledgeSyncStatus）。
 */
export async function studioKnowledge(args: string[]) {
  const sub = args[0];
  try {
    switch (sub) {
      case 'upsert': {
        const flags = parseFlags(args.slice(1));
        let content = flags.content || '';
        if (flags.file && !content) {
          try {
            content = fs.readFileSync(flags.file, 'utf-8');
          } catch (e: any) {
            console.error(`Failed to read file: ${flags.file}`);
            console.error(String(e));
            return;
          }
        }
        if (!flags.scope || !flags.title || !content) {
          console.error('Usage: studio knowledge upsert --scope <scope> --title <title> (--content <text> | --file <path>) [--type architecture|process|guideline] [--source <source>]');
          return;
        }
        const r = await fetch(`${KNOWLEDGE_INTERNAL}/upsert`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope: flags.scope,
            title: flags.title,
            content,
            type: flags.type || 'architecture',
            source: flags.source || 'cli',
          }),
        });
        if (!r.ok) {
          const err: any = await r.json().catch(() => ({ error: r.statusText }));
          console.error(`API error ${r.status}: ${err.error || r.statusText}`);
          return;
        }
        console.log(JSON.stringify(await r.json(), null, 2));
        break;
      }
      case 'sync-status': {
        const r = await fetch(`${KNOWLEDGE_INTERNAL}/sync-status`);
        if (!r.ok) {
          const err: any = await r.json().catch(() => ({ error: r.statusText }));
          console.error(`API error ${r.status}: ${err.error || r.statusText}`);
          return;
        }
        console.log(JSON.stringify(await r.json(), null, 2));
        break;
      }
      case 'eval': {
        const evalArgs = args.slice(1);
        if (evalArgs.some(arg => arg !== '--force')) {
          console.error('Usage: studio knowledge eval [--force]');
          process.exitCode = 1;
          return;
        }
        // 模块总出口会加载真实知识单例；runner 必须在父进程保持未装配状态。
        // eslint-disable-next-line local/no-deep-module-import
        const { runRetrievalEval } = await import('../modules/knowledge/retrieval-eval/index.js');
        const report = await runRetrievalEval({ force: evalArgs.includes('--force') });
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = report.status === 'succeeded' ? 0 : 1;
        break;
      }
      case 'eval-candidates': {
        const candidateArgs = args.slice(1);
        let maxCandidates: number | undefined;
        let maxLlmTokens: number | undefined;
        const valid = candidateArgs.length % 2 === 0 && candidateArgs.every((arg, index) => {
          if (index % 2 === 0) return arg === '--max-candidates' || arg === '--token-budget';
          return /^[1-9]\d*$/.test(arg);
        });
        if (!valid) {
          console.error('Usage: studio knowledge eval-candidates [--max-candidates N] [--token-budget N]');
          process.exitCode = 1;
          return;
        }
        for (let i = 0; i < candidateArgs.length; i += 2) {
          if (candidateArgs[i] === '--max-candidates') maxCandidates = Number(candidateArgs[i + 1]);
          else maxLlmTokens = Number(candidateArgs[i + 1]);
        }
        // eslint-disable-next-line local/no-deep-module-import
        const { generateRetrievalEvalCandidates } = await import('../modules/knowledge/retrieval-eval/candidate-generator.js');
        const report = await generateRetrievalEvalCandidates({ maxCandidates, maxLlmTokens });
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = report.status === 'succeeded' ? 0 : 1;
        break;
      }
      default:
        console.log('studio knowledge <upsert|sync-status|eval|eval-candidates>');
    }
  } catch (e: any) {
    if (e?.cause?.code === 'ECONNREFUSED') {
      console.error('API server not running. Run: studio up');
    } else {
      console.error(`API error: ${e}`);
    }
  }
}

export async function studioEnv() {
  try {
    const data = await apiGet('/knowledge/gaps/environment');
    const item = (data as any)?.data?.[0] || data;
    console.log(JSON.stringify(item, null, 2));
  } catch (e: any) {
    if (e?.cause?.code === 'ECONNREFUSED') console.error('API server not running. Run: studio up');
    else console.error(`API error: ${e}`);
  }
}

export async function studioMcp(args: string[]) {
  const sub = args[0] || 'tools';
  // #566 P3：install 是纯本地文件操作 + health 探测，不需要登录 token
  if (sub === 'install') {
    const { mcpInstall } = await import('./mcp-install.js');
    return mcpInstall(args.slice(1));
  }
  try {
    switch (sub) {
      case 'tools':
        console.log(JSON.stringify(await apiGet('/mcp/tools'), null, 2));
        break;
      case 'health':
        console.log(JSON.stringify(await apiGet('/mcp/health'), null, 2));
        break;
      default:
        console.log('studio mcp <tools|health|install>');
    }
  } catch (e: any) {
    if (e?.cause?.code === 'ECONNREFUSED') console.error('API server not running. Run: studio up');
    else console.error(`API error: ${e}`);
  }
}

export async function studioHarnessCli(args: string[]) {
  try {
    const req = createRequire(import.meta.url);
    const entry = req.resolve('@dommaker/harness');
    const harnessBin = path.join(path.dirname(entry), '..', 'bin', 'harness.js');
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [harnessBin, ...args], { stdio: 'inherit' });
      child.once('error', reject);
      child.once('close', code => {
        if (code === 0) resolve();
        else reject(new Error(`harness exited with code ${code}`));
      });
    });
  } catch { /* harness CLI handles errors */ }
}
