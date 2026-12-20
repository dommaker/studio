import * as ts from 'typescript';

export interface PhysicalStoreWriteViolation {
  kind: string;
  line: number;
}

const PHYSICAL_WRITE_METHODS = new Set([
  'appendEvent',
  'claimWorkUnit',
  'commitRemoval',
  'commitSnapshot',
  'createSnapshotGuarded',
  'flushWorkUnitLeases',
  'reconcileIndex',
  'refreshWorkUnitLease',
  'removeSnapshot',
  'upsertSnapshot',
]);

function calledName(call: ts.CallExpression): string | null {
  const expression = call.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) {
    return expression.argumentExpression.text;
  }
  return null;
}

function isRunCommandExecute(call: ts.CallExpression): boolean {
  const expression = call.expression;
  if (!ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) return false;
  const receiver = expression.expression.getText().replace(/\s+/g, '');
  return receiver === 'commands' || receiver === 'this.commands' || receiver.startsWith('getRunCommandHandler(');
}

function insideRunCommandCommit(ancestors: readonly ts.Node[]): boolean {
  return ancestors.some((node, index) => {
    if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
    const property = ancestors[index + 1];
    const object = ancestors[index + 2];
    const call = ancestors[index + 3];
    return ts.isPropertyAssignment(property)
      && property.name.getText() === 'commit'
      && ts.isObjectLiteralExpression(object)
      && ts.isCallExpression(call)
      && isRunCommandExecute(call)
      && call.arguments[0] === object;
  });
}

export function findPhysicalStoreWriteViolations(source: string, fileName: string): PhysicalStoreWriteViolation[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: PhysicalStoreWriteViolation[] = [];
  const bindings = new Map<string, string>();

  const bindMethod = (localName: string, methodName: string): void => {
    if (PHYSICAL_WRITE_METHODS.has(methodName)) bindings.set(localName, methodName);
  };
  const collectBindings = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && ts.isPropertyAccessExpression(node.initializer)) {
        bindMethod(node.name.text, node.initializer.name.getText());
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name)) {
            bindMethod(element.name.text, (element.propertyName ?? element.name).getText());
          }
        }
      }
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sourceFile);

  const visit = (node: ts.Node, ancestors: readonly ts.Node[]): void => {
    if (ts.isCallExpression(node)) {
      const name = calledName(node);
      const kind = name && PHYSICAL_WRITE_METHODS.has(name) ? name : name ? bindings.get(name) : undefined;
      if (kind && !insideRunCommandCommit(ancestors)) {
        violations.push({
          kind,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
        });
      }
    }
    ts.forEachChild(node, child => visit(child, [node, ...ancestors]));
  };
  visit(sourceFile, []);
  return violations;
}
