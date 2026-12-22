import ts from "typescript-api";

/** Calls that run the function at this argument position before returning, and do not keep it. */
const SYNCHRONOUS = new Map([...["map", "filter", "find", "findIndex", "findLast", "findLastIndex", "some", "every", "reduce", "reduceRight", "forEach",
  "flatMap", "sort", "toSorted"].map(name => [name, 0] as const), ...["from", "replace", "replaceAll", "groupBy"].map(name => [name, 1] as const)]);
const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isAccessor(node);
const unwrap = (node: ts.Node): ts.Node =>
  ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) ? unwrap(node.expression) : node;
const calledName = (node: ts.Expression) => { const callee = unwrap(node); return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ""; };

/** The outermost expression that is only this value: (f), f as Open, f!. */
const whole = (node: ts.Node): ts.Node => { let value = node; while (unwrap(value.parent) !== value.parent) value = value.parent; return value; };
/** Whether a function at this position is run by a call and then dropped. */
const runsNow = (value: ts.Node): boolean => {
  const call = value.parent;
  if (ts.isCallExpression(call)) return call.expression === value || SYNCHRONOUS.has(calledName(call.expression)) && call.arguments[SYNCHRONOUS.get(calledName(call.expression))!] === value;
  // buildMessageRailItems(messages, { botName }) resolves the names while it runs.
  const options = call.parent, builder = options?.parent;
  return ts.isPropertyAssignment(call) && call.name.getText() === "botName" && builder && ts.isCallExpression(builder) && ts.isIdentifier(builder.expression)
    && builder.expression.text === "buildMessageRailItems" && builder.arguments[1] === options;
};
const isReference = (id: ts.Identifier) => !(ts.isPropertyAccessExpression(id.parent) && id.parent.name === id)
  && !((ts.isPropertyAssignment(id.parent) || ts.isMethodDeclaration(id.parent) || ts.isVariableDeclaration(id.parent) || ts.isFunctionDeclaration(id.parent) || ts.isParameter(id.parent)
    || ts.isBindingElement(id.parent)) && id.parent.name === id);

/** Memoized functions written inside a component that is rebuilt on every
 * update, as "Component.name [dependencies]". Each one holds the scope of the
 * render that created it, and two that can be replaced without each other build
 * a chain of old scopes. Functions made by a module-level factory from values
 * hold only their arguments and are not listed; neither are `[]` callbacks,
 * which are never replaced. This reads syntax only: it is a tripwire for the
 * usual ways of writing the pattern, not an escape analysis. */
export function retainedScopes(source: string): string[] {
  const file = ts.createSourceFile("source.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), found: string[] = [], hooks = new Map<string, string>();
  for (const node of file.statements) if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings))
    for (const { name, propertyName } of node.importClause.namedBindings.elements) if (propertyName) hooks.set(name.text, propertyName.text);

  /** The function an identifier names, when it is declared inside a component. */
  const declared = (id: ts.Identifier): ts.Node | undefined => {
    for (let scope: ts.Node = id.parent; !ts.isSourceFile(scope); scope = scope.parent) {
      if (isFunction(scope) && scope.parameters.some(({ name }) => ts.isIdentifier(name) && name.text === id.text)) return undefined;
      if (!ts.isBlock(scope)) continue;
      for (const statement of scope.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === id.text) return statement;
        if (!ts.isVariableStatement(statement)) continue;
        for (const { name, initializer } of statement.declarationList.declarations)
          if (ts.isIdentifier(name) && name.text === id.text) return initializer && isFunction(unwrap(initializer)) ? unwrap(initializer) : undefined;
      }
    }
    return undefined;
  };
  /** Whether evaluating this expression hands out a function of this render. */
  const escapes = (root: ts.Node): boolean => {
    const kept = (node: ts.Node): boolean => {
      const value = whole(node);
      if (runsNow(value)) return false;
      // A local helper stays local while it is only called.
      const helper = ts.isVariableDeclaration(value.parent) && ts.isIdentifier(value.parent.name) ? value.parent.name : ts.isFunctionDeclaration(node) ? node.name : undefined;
      if (!helper) return true;
      let result = false;
      const uses = (use: ts.Node) => { if (ts.isIdentifier(use) && use.text === helper.text && isReference(use)) result ||= kept(use); ts.forEachChild(use, uses); };
      uses(root); return result;
    };
    let result = false;
    const visit = (node: ts.Node) => {
      if (result) return;
      if (isFunction(node)) result = kept(node);
      else if (ts.isIdentifier(node) && isReference(node)) {
        const target = declared(node);
        if (target && (target.pos < root.pos || target.end > root.end)) result = kept(node);
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(root, visit); return result;
  };
  const owner = (node: ts.Node): string => {
    let name = "";
    for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
      if (ts.isFunctionDeclaration(scope) && scope.name) name = scope.name.text;
      else if (isFunction(scope) && ts.isVariableDeclaration(scope.parent) && ts.isIdentifier(scope.parent.name)) name = scope.parent.name.text;
    }
    return name;
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const written = calledName(node.expression), hook = hooks.get(written) ?? written, [argument, deps] = node.arguments;
      const list = deps && unwrap(deps);
      if (argument && (hook === "useCallback" || hook === "useMemo") && !(list && ts.isArrayLiteralExpression(list) && !list.elements.length)) {
        const given = unwrap(argument), value = (ts.isIdentifier(given) ? declared(given) : undefined) ?? given;
        if (hook === "useCallback" && isFunction(value) || escapes(value)) {
          let target: ts.Node = node; while (!ts.isStatement(target) && !ts.isVariableDeclaration(target)) target = target.parent;
          const name = ts.isVariableDeclaration(target) ? target.name.getText(file) : "(inline)";
          found.push(`${owner(node)}.${name} ${deps ? deps.getText(file).replace(/\s+/g, " ") : "(no dependencies)"}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file); return found;
}
