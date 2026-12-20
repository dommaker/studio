/**
 * 同步 harness 配置到当前安装版本，由 prepare 触发，
 * 确保 pnpm install / update / add 后自动同步。
 *
 * #766：版本比对与 init 收进 harness 公共接口 ensureHarnessConfig——
 * 本脚本不再直读 node_modules 里的 package.json 版本与 .harness/config.yml，
 * 也不再 spawn `npx harness init`；失败只 console.error，不阻断安装。
 */

async function main() {
  let ensureHarnessConfig;
  try {
    ({ ensureHarnessConfig } = require('@dommaker/harness'));
  } catch {
    return; // harness 未安装（如裁剪安装）→ 无需同步
  }
  const result = await ensureHarnessConfig(process.cwd());
  if (result.initialized) {
    console.log(`harness config synced to ${result.version}`);
  }
}

main().catch((err) => {
  // Silent fail — don't block install
  console.error('harness-sync:', err.message);
});
