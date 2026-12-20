#!/usr/bin/env node
// Studio CLI — 统一入口
// studio run web / studio up / studio project add / studio workon
// 2026-07-20: 按命令域拆分子模块（shared/server/dev/data/config/admin），本文件保留入口/分发/门面

import { extractConfigFlag } from './shared.js';
import { studioUp, studioStatus, studioStop, studioRestart, studioLogs } from './server.js';
import { studioTest, studioBuild } from './dev.js';
import { apiCommand, studioKnowledge, studioEnv, studioMcp, studioHarnessCli } from './data.js';
import { studioConfig } from './config.js';
import { studioMigrate } from './migrate.js';
import { studioProject, studioWorkon } from './admin.js';
import { studioRunWeb } from './run-web.js';

async function main() {
  const { configPath, args } = extractConfigFlag(process.argv.slice(2));
  const cmd = args[0];

  switch (cmd) {
    case 'run':
      // #571：studio run web = npm 本地形态一体起服务总入口（旧 studio run 提交需求语义已随 #569 移除）
      if (args[1] === 'web') {
        await studioRunWeb(args.slice(1));
      } else {
        console.error('Usage: studio run web [--port <n>]');
        process.exit(1);
      }
      break;
    case 'up':
      await studioUp(configPath);
      break;
    case 'project':
      studioProject(args.slice(1));
      break;
    case 'workon':
      studioWorkon(args[1]);
      break;
    case 'stop':
      await studioStop();
      break;
    case 'restart':
      await studioRestart();
      break;
    case 'logs':
      await studioLogs();
      break;
    case 'build':
      studioBuild();
      break;
    case 'status':
      await studioStatus();
      break;
    case 'test':
      await studioTest();
      break;
    case 'knowledge':
      await studioKnowledge(args.slice(1));
      break;
    case 'knowledge-eval-worker': {
      // eslint-disable-next-line local/no-deep-module-import -- 隐藏 worker 入口不进入模块公共面。
      const { runRetrievalEvalWorker } = await import('../modules/knowledge/retrieval-eval/worker.js');
      await runRetrievalEvalWorker(args[1]);
      break;
    }
    case 'channel':
      await apiCommand('channels', args.slice(1));
      break;
    case 'env':
      await studioEnv();
      break;
    case 'mcp':
      await studioMcp(args.slice(1));
      break;
    case 'harness':
      await studioHarnessCli(args.slice(1));
      break;
    case 'skill': {
      // #568：export/validate/install 为纯本地文件操作（daemon 离线可用），其余维持 HTTP API
      const sub = args[1];
      if (sub === 'export' || sub === 'validate' || sub === 'install') {
        const { studioSkill } = await import('./skill.js');
        process.exitCode = await studioSkill(args.slice(1));
      } else {
        await apiCommand('skills', args.slice(1));
      }
      break;
    }
    case 'config':
      await studioConfig(args.slice(1));
      break;
    case 'migrate':
      // M6：v11 代数据区的显式升级入口（正常启动 fail-closed 指向这里）
      process.exitCode = await studioMigrate();
      break;
    default:
      console.log('Studio CLI');
      console.log('');
      console.log('  服务管理:');
      console.log('    studio run web            Start Studio (API + web) in foreground — npm 本地形态总入口');
      console.log('    studio up                 Start Studio server');
      console.log('    studio stop               Stop Studio server');
      console.log('    studio restart            Restart Studio server');
      console.log('    studio status             Health check (server + channels + trajectory)');
      console.log('    studio logs               View server logs (tail -f)');
      console.log('');
      console.log('  开发:');
      console.log('    studio build              Build all packages (pnpm build)');
      console.log('    studio test               Quick API E2E test (8 checks)');
      console.log('');
      console.log('  数据:');
      console.log('    studio migrate             显式迁移 v11 代数据区到当前版本（正常启动遇旧数据会拒启并指向本命令）');
      console.log('    studio knowledge <upsert|sync-status|eval|eval-candidates>  Knowledge base / offline retrieval evaluation');
      console.log('    studio channel <list>      Channel list');
      console.log('    studio env <show>          Environment snapshot');
      console.log('    studio mcp <tools|health|install>  MCP Server management / install read-only MCP into agent');
      console.log('    studio skill <list>        Skills list');
      console.log('    studio skill validate <dir>       Validate skill directory (local, offline)');
      console.log('    studio skill export <name> [dir]  Export skill from data dir (local, offline)');
      console.log('    studio skill install <dir>        Install skill into data dir (local, offline)');
      console.log('    studio harness <check>     Harness constraint check');
      console.log('');
      console.log('  配置:');
      console.log('    studio config list        View API keys (masked)');
      console.log('    studio config set K=V     Set config value');
      console.log('    studio config check       Verify config completeness');
      console.log('');
      console.log('  管理:');
      console.log('    studio project add <path> Register a project');
      console.log('    studio project list       List registered projects');
      console.log('    studio workon <name>      Set active project');
      break;
  }
}

main().catch((err) => {
  console.error('Studio CLI error:', err);
  process.exit(1);
});
