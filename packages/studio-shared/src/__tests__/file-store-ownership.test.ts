import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import * as ts from 'typescript';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PACKAGE_ROOT = path.resolve(__dirname, '../..');
const SHARED_SRC = path.resolve(__dirname, '..');
const REMOVED_FILES = [
  'src/channels-codec.ts',
  'src/file-store/file-store-default.ts',
  'src/file-store/file-store-entities.ts',
  'src/file-store/file-store-messages.ts',
  'src/file-store/file-store-messages-archive.ts',
  'src/file-store/file-store-messages-core.ts',
  'src/file-store/file-store-messages-query.ts',
  'src/file-store/file-store-types.ts',
  'src/file-store/file-store-workunit.ts',
  'src/file-store/workunit-current-projection.ts',
  'src/file-store/workunit-metadata-repository.ts',
];
const REMOVED_EXPORTS = new Set([
  'AgentProfileData', 'RuntimeStateData', 'ChannelData', 'ChannelMessageData', 'ChannelMessageRow',
  'QueryOpts', 'MessagePageOpts', 'MessagePage', 'MessageCompactionOptions', 'MessageArchiveOptions',
  'RequirementData', 'RequirementStatus', 'RequirementFilter', 'EvolutionProposalData',
  'EvolutionProposalStatus', 'EvolutionProposalFilter', 'EvolutionTargetType',
  'EvolutionMetricSnapshot', 'EvolutionObservation', 'FileStoreOptions', 'formatRequirementId',
  'formatEvolutionId', 'parseChannels', 'stringifyChannels', 'getDefaultFileStore',
  'setDefaultFileStore', 'resetDefaultFileStoreForTesting',
]);
const REMOVED_MODULE = /(?:channels-codec|file-store-(?:default|entities|messages(?:-|$)|types|workunit)|workunit-(?:current-projection|metadata-repository))/;
const REMOVED_METHODS = new Set([
  'appendMessage', 'softDeleteMessage', 'getChannelVersion', 'getMessagesSince', 'readMessagesTail',
  'readChannelMessagesDelta', 'listMessageChannelIds', 'queryMessages', 'queryMessagesPage',
  'queryAllMessages', 'getMessageById', 'archiveChannelMessages', 'thawWorkUnitMessages',
  'getProfile', 'listProfiles', 'createProfile', 'updateProfile', 'deleteProfile',
  'getState', 'listStates', 'createState', 'updateState', 'deleteState', 'sweepEmptyAgentDirs',
  'getChannel', 'listChannels', 'createChannel', 'updateChannel', 'deleteChannel',
  'allocateRequirementSeq', 'createRequirement', 'getRequirement', 'listRequirements', 'updateRequirement',
  'allocateEvolutionSeq', 'createEvolutionProposal', 'getEvolutionProposal', 'listEvolutionProposals',
  'updateEvolutionProposal',
]);
const NODE_BUILTINS = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (['node_modules', 'dist', 'dist-npm', '.git', 'coverage'].includes(entry.name)) return [];
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [file] : [];
  });
}

function moduleSpecifiers(source: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

describe('FileStore 最终所有权（#773）', () => {
  it('旧实体、WU、Messages、metadata、codec 与默认实例实现全部不存在', () => {
    expect(REMOVED_FILES.filter(file => fs.existsSync(path.join(PACKAGE_ROOT, file)))).toEqual([]);
  });

  it('AST 证明全仓不再 import 旧 shared 业务导出或旧实现叶文件', { timeout: 30_000 }, () => {
    const violations: string[] = [];
    for (const file of ['apps', 'packages', 'scripts', 'tests'].flatMap(dir => sourceFiles(path.join(REPO_ROOT, dir)))) {
      const source = parse(file);
      for (const specifier of moduleSpecifiers(source)) {
        if (REMOVED_MODULE.test(specifier)) {
          violations.push(`${path.relative(REPO_ROOT, file)}: ${specifier}`);
        }
      }
      const visit = (node: ts.Node): void => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
          && ts.isStringLiteral(node.moduleSpecifier)) {
          const specifier = node.moduleSpecifier.text;
          const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings
            : node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause : undefined;
          if ((specifier === '@dommaker/studio-shared' || specifier === '@dommaker/studio-shared/types'
              || specifier === '../entity-types.js' || specifier === './file-store')
            && bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
            for (const element of bindings.elements) {
              const imported = element.propertyName?.text ?? element.name.text;
              if (REMOVED_EXPORTS.has(imported)) {
                violations.push(`${path.relative(REPO_ROOT, file)}: ${specifier} ${imported}`);
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(violations).toEqual([]);
  });

  it('TypeChecker 证明全仓 shared FileStore 接收者的 39 个旧业务调用归零', { timeout: 120_000 }, () => {
    const files = ['apps', 'packages', 'scripts', 'tests'].flatMap(dir => sourceFiles(path.join(REPO_ROOT, dir)));
    const program = ts.createProgram(files, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmit: true,
    });
    const checker = program.getTypeChecker();
    const violations: string[] = [];
    const isSharedFileStore = (expression: ts.Expression): boolean => {
      const type = checker.getTypeAtLocation(expression);
      return (type.isUnion() ? type.types : [type]).some(candidate => {
        const symbol = candidate.getSymbol();
        return symbol?.getName() === 'FileStore' && symbol.declarations?.some(declaration => {
          const file = declaration.getSourceFile().fileName.replaceAll('\\', '/');
          return file.endsWith('packages/studio-shared/src/file-store/index.ts')
            || file.endsWith('packages/studio-shared/dist/file-store/index.d.ts');
        });
      }) ?? false;
    };
    const methodCall = (node: ts.CallExpression): { name: string; receiver?: ts.Expression } | null => {
      if (ts.isPropertyAccessExpression(node.expression)) {
        return { name: node.expression.name.text, receiver: node.expression.expression };
      }
      if (ts.isElementAccessExpression(node.expression) && ts.isStringLiteral(node.expression.argumentExpression)) {
        return { name: node.expression.argumentExpression.text, receiver: node.expression.expression };
      }
      return ts.isIdentifier(node.expression) ? { name: node.expression.text } : null;
    };

    for (const file of files) {
      const source = program.getSourceFile(file);
      if (!source) continue;
      const aliases = new Set<string>();
      const collectAliases = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && node.initializer) {
          if (ts.isObjectBindingPattern(node.name) && isSharedFileStore(node.initializer)) {
            for (const element of node.name.elements) {
              const name = (element.propertyName ?? element.name);
              if (ts.isIdentifier(name) && REMOVED_METHODS.has(name.text) && ts.isIdentifier(element.name)) {
                aliases.add(element.name.text);
              }
            }
          } else if (ts.isIdentifier(node.name)) {
            const initializer = node.initializer;
            const receiver = ts.isPropertyAccessExpression(initializer) || ts.isElementAccessExpression(initializer)
              ? initializer.expression : null;
            const name = ts.isPropertyAccessExpression(initializer) ? initializer.name.text
              : ts.isElementAccessExpression(initializer) && ts.isStringLiteral(initializer.argumentExpression)
                ? initializer.argumentExpression.text : '';
            if (receiver && REMOVED_METHODS.has(name) && isSharedFileStore(receiver)) aliases.add(node.name.text);
          }
        }
        ts.forEachChild(node, collectAliases);
      };
      collectAliases(source);

      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const call = methodCall(node);
          if (call && REMOVED_METHODS.has(call.name)
            && ((call.receiver && isSharedFileStore(call.receiver)) || (!call.receiver && aliases.has(call.name)))) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            violations.push(`${path.relative(REPO_ROOT, file)}:${line + 1} ${call.name}()`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(violations).toEqual([]);
  });

  it('shared 生产代码不依赖 API 业务域，/web 传递闭包不含 Node/API', () => {
    const sharedViolations = sourceFiles(SHARED_SRC).filter(file => !file.includes(`${path.sep}__tests__${path.sep}`))
      .flatMap(file => moduleSpecifiers(parse(file))
        .filter(specifier => specifier.includes('apps/api') || specifier === '@dommaker/studio-api')
        .map(specifier => `${path.relative(REPO_ROOT, file)}: ${specifier}`));
    expect(sharedViolations).toEqual([]);

    const visited = new Set<string>();
    const webViolations: string[] = [];
    const visitWeb = (file: string): void => {
      if (visited.has(file)) return;
      visited.add(file);
      for (const specifier of moduleSpecifiers(parse(file))) {
        if (NODE_BUILTINS.has(specifier) || specifier.includes('apps/api')) {
          webViolations.push(`${path.relative(REPO_ROOT, file)}: ${specifier}`);
        } else if (specifier.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), specifier).replace(/\.js$/, '.ts');
          if (fs.existsSync(resolved)) visitWeb(resolved);
        }
      }
    };
    visitWeb(path.join(SHARED_SRC, 'web.ts'));
    expect(webViolations).toEqual([]);
  });
});
