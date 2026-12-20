/**
 * 公开协议债新增消费者 CI 门。存量按规则 + 文件 + 出现次数冻结；
 * 新增为 new-consumer，删除后未回收基线为 stale-baseline。
 *
 * 用法：node scripts/check-public-contract-debt.mjs [--json]
 * 测试夹具可传 --root <dir> --baseline <json>；违规 exit 1，参数/读取错误 exit 2。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const SOURCE_ROOTS = ['apps/web/src', 'apps/api/src', 'packages/studio-contract/src'];

function productionFiles(root) {
  return SOURCE_ROOTS.flatMap(sourceRoot => {
    const directory = path.join(root, sourceRoot);
    if (!fs.existsSync(directory)) return [];
    return walk(directory);
  });
}

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === '__tests__') return [];
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return walk(file);
    if (!/\.[cm]?[jt]sx?$/.test(entry.name) || /\.(?:test|spec)\.[^.]+$/.test(entry.name)) return [];
    return [file];
  });
}

function sourceFile(file) {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function countIdentifiers(source, name) {
  let count = 0;
  function visit(node) {
    if (ts.isIdentifier(node) && node.text === name
      && !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)) {
      count += 1;
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === name) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

/**
 * Web 侧原始 WU metadata 消费计数（M2 退出条件 enforcement）：
 *  - 手工解析 helper 调用（parseWuMeta / parseBlockedBy，含命名空间下标形态）——helper 本体已删除，
 *    任何命中即回潮；
 *  - JSON.parse(...) 实参文本含 metadata 的手工解析。
 * typed 读模型（wu.task/waiting/execution/approval/delivery/analysis 分区）消费不计。
 */
function countWebRawMetadataConsumption(source) {
  let count = 0;
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const calleeText = ts.isIdentifier(callee) ? callee.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
          ? callee.argumentExpression.text
          : null;
      if (calleeText === 'parseWuMeta' || calleeText === 'parseBlockedBy') {
        // 函数定义本身不算消费（wuMeta.ts 已删除，此处只防调用回潮）
        const isDeclaration = ts.isIdentifier(callee) && ts.isFunctionDeclaration(callee.parent)
          && callee.parent.name === callee;
        if (!isDeclaration) count += 1;
      } else if (ts.isPropertyAccessExpression(callee)
        && callee.name.text === 'parse' && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'JSON') {
        if (node.arguments.some(arg => /metadata/i.test(arg.getText(source)))) count += 1;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

function namedChannels(node) {
  return ts.isIdentifier(node) && node.text === 'channels' || ts.isStringLiteral(node) && node.text === 'channels';
}

function isAgentMutationObject(node) {
  const object = node.parent;
  if (!object || !ts.isObjectLiteralExpression(object)) return false;
  const call = object.parent;
  return call && ts.isCallExpression(call)
    && /(?:create|update)(?:Agent|AgentProfile)$/.test(call.expression.getText());
}

function isAgentProfileExpression(node, source) {
  return /(?:^|\.)(?:profile|agent|role|input)$/i.test(node.getText(source));
}

function countAgentProfileChannels(source, relative) {
  const profileService = relative === 'apps/api/src/modules/agents/agent-profile.service.ts';
  const profileContract = relative === 'packages/studio-contract/src/agent-profiles.ts';
  const webAgentApi = relative === 'apps/web/src/api/channel.ts';
  let count = 0;
  function visit(node) {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'channels'
      && (profileService || isAgentProfileExpression(node.expression, source))) {
      count += 1;
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === 'channels'
      && (profileService || isAgentProfileExpression(node.expression, source))) {
      count += 1;
    }
    if (ts.isPropertyAssignment(node) && namedChannels(node.name)
      && (profileService || profileContract || isAgentMutationObject(node))) {
      count += 1;
    }
    if (ts.isBindingElement(node) && namedChannels(node.propertyName ?? node.name)) {
      const declaration = node.parent.parent;
      if (ts.isVariableDeclaration(declaration) && declaration.initializer
        && isAgentProfileExpression(declaration.initializer, source)) {
        count += 1;
      }
    }
    if (ts.isPropertySignature(node) && namedChannels(node.name) && (profileService || profileContract || webAgentApi)) count += 1;
    if (profileService && ts.isStringLiteral(node) && node.text === 'channels') count += 1;
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

function isUpdateMetadataMember(node) {
  return ts.isPropertyAccessExpression(node) && node.name.text === 'updateMetadata'
    || ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === 'updateMetadata';
}

function countOpenMetadataWrites(source) {
  const aliases = new Set();
  let count = 0;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const name = element.propertyName ?? element.name;
          if (ts.isIdentifier(name) && name.text === 'updateMetadata' && ts.isIdentifier(element.name)) {
            aliases.add(element.name.text);
          }
        }
      } else if (ts.isIdentifier(node.name) && isUpdateMetadataMember(node.initializer)) {
        aliases.add(node.name.text);
      }
    }
    if (ts.isCallExpression(node)) {
      if (isUpdateMetadataMember(node.expression)) count += 1;
      if (ts.isIdentifier(node.expression) && aliases.has(node.expression.text)) count += 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

export function scanPublicContractConsumers(root) {
  const counts = {
    'web-workunit-metadata': {},
    'agent-profile-channels': {},
    'workunit-open-metadata-write': {},
  };
  for (const file of productionFiles(root)) {
    const relative = path.relative(root, file).replaceAll('\\', '/');
    const source = sourceFile(file);
    if (relative.startsWith('apps/web/src/')) {
      const count = countWebRawMetadataConsumption(source);
      if (count > 0) counts['web-workunit-metadata'][relative] = count;
    }
    const channelCount = countAgentProfileChannels(source, relative);
    if (channelCount > 0) counts['agent-profile-channels'][relative] = channelCount;
    if (relative.startsWith('apps/api/src/') && !relative.startsWith('apps/api/src/modules/workunit/')) {
      const count = countOpenMetadataWrites(source);
      if (count > 0) counts['workunit-open-metadata-write'][relative] = count;
    }
  }
  return counts;
}

export function checkPublicContractDebt(root, baseline) {
  const actual = scanPublicContractConsumers(root);
  const violations = [];
  for (const rule of new Set([...Object.keys(baseline), ...Object.keys(actual)])) {
    const expectedFiles = baseline[rule] ?? {};
    const actualFiles = actual[rule] ?? {};
    for (const file of new Set([...Object.keys(expectedFiles), ...Object.keys(actualFiles)])) {
      const expected = expectedFiles[file] ?? 0;
      const count = actualFiles[file] ?? 0;
      if (count > expected) violations.push({ kind: 'new-consumer', rule, file, expected, actual: count });
      if (count < expected) violations.push({ kind: 'stale-baseline', rule, file, expected, actual: count });
    }
  }
  return { ok: violations.length === 0, violations };
}

export function formatViolations(violations) {
  return violations.map(violation =>
    `  [${violation.kind}] ${violation.rule} ${violation.file}: baseline=${violation.expected}, actual=${violation.actual}`,
  ).join('\n');
}

function parseArgs(argv) {
  const options = {
    root: REPO_ROOT,
    baseline: path.join(SCRIPT_DIR, 'public-contract-debt-baseline.json'),
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--root') options.root = path.resolve(argv[++index]);
    else if (arg === '--baseline') options.baseline = path.resolve(argv[++index]);
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const baseline = JSON.parse(fs.readFileSync(options.baseline, 'utf8'));
    const result = checkPublicContractDebt(options.root, baseline);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log('check-public-contract-debt: OK（无新增公开协议债消费者，基线无漂移）');
    } else {
      console.error(`check-public-contract-debt: FAIL（${result.violations.length} 项违规）`);
      console.error(formatViolations(result.violations));
      console.error('处置：不要新增旧协议消费者；删除存量消费后，同步回收 scripts/public-contract-debt-baseline.json。');
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(`check-public-contract-debt: ERROR（${error instanceof Error ? error.message : String(error)}）`);
    process.exitCode = 2;
  }
}
