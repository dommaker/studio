import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';

const SRC = path.resolve(__dirname, '../../..');
const MESSAGE_METHODS = new Set([
  'appendMessage', 'softDeleteMessage', 'getMessageById', 'queryMessages', 'queryMessagesPage',
  'queryAllMessages', 'readMessagesTail', 'readChannelMessagesDelta', 'listMessageChannelIds',
  'getChannelVersion', 'getMessagesSince', 'archiveChannelMessages', 'thawWorkUnitMessages',
]);
const MESSAGE_TYPES = new Set([
  'ChannelMessageData', 'ChannelMessageRow', 'QueryOpts', 'MessagePageOpts', 'MessagePage',
  'MessageCompactionOptions', 'MessageArchiveOptions',
]);
const DOMAIN_RECEIVERS = new Set([
  'store', 'reader', 'provider', 'archiveStore', 'messageStore', 'compacting', 'independent',
  'narrowStore', 'emptyStore', 'getChannelMessageStore()', 'channelMessageReadPort()',
  'messageReader', '(awaitchannelMessageReadPort())', "(awaitworkUnitPort('message'))",
  '(awaitmessagePort(deps))', 'message', 'this', 'this.messageStore', 'this.core', 'this.query', 'this.archive',
]);

function productionFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === '__tests__' || entry.name === 'node_modules') return [];
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(file);
    return entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [file] : [];
  });
}

function calledMethod(node: ts.CallExpression): { name: string; receiver: string } | null {
  if (ts.isPropertyAccessExpression(node.expression)) {
    return { name: node.expression.name.text, receiver: node.expression.expression.getText().replaceAll(' ', '') };
  }
  if (ts.isElementAccessExpression(node.expression) && ts.isStringLiteral(node.expression.argumentExpression)) {
    return {
      name: node.expression.argumentExpression.text,
      receiver: node.expression.expression.getText().replaceAll(' ', ''),
    };
  }
  return null;
}

describe('Channels Messages ownership（#772）', () => {
  it('AST 证明生产源码不经旧 FileStore 调 Messages 或 import shared persistence 类型', () => {
    const violations: string[] = [];
    for (const file of productionFiles(SRC)) {
      const sourceFile = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
          && node.moduleSpecifier.text === '@dommaker/studio-shared' && node.importClause?.namedBindings
          && ts.isNamedImports(node.importClause.namedBindings)) {
          for (const element of node.importClause.namedBindings.elements) {
            const imported = element.propertyName?.text ?? element.name.text;
            if (MESSAGE_TYPES.has(imported)) violations.push(`${file}: shared ${imported}`);
          }
        }
        if (ts.isCallExpression(node)) {
          const method = calledMethod(node);
          if (method && MESSAGE_METHODS.has(method.name) && !DOMAIN_RECEIVERS.has(method.receiver)) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            violations.push(`${file}:${line + 1} ${method.receiver}.${method.name}()`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(violations).toEqual([]);
  });

  it('Ops 不拼消息路径，provider 不含写口、路径或 WU store', () => {
    const ops = fs.readFileSync(path.join(SRC, 'modules/ops/overview-projection.ts'), 'utf8');
    expect(ops).not.toContain('messages.jsonl');
    expect(ops).not.toContain('node:path');

    const provider = fs.readFileSync(path.join(SRC, 'modules/channels/channel-message-read-port.ts'), 'utf8');
    for (const forbidden of ['appendMessage', 'softDeleteMessage', 'archiveChannelMessages', 'thawWorkUnitMessages', 'messagesPath', 'WorkUnitStore']) {
      expect(provider).not.toContain(forbidden);
    }
  });
});
