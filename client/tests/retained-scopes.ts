import ts from "typescript-api";

/** Calls that run their function argument before returning and do not keep it. */
const SYNCHRONOUS = new Set(["map", "filter", "find", "findIndex", "findLast", "findLastIndex", "some", "every", "reduce", "reduceRight", "forEach",
  "flatMap", "sort", "toSorted", "from", "replace", "replaceAll", "fromEntries", "groupBy", "buildMessageRailItems"]);
const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isAccessor(node);
const unwrap = (node: ts.Node): ts.Node =>
  ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) ? unwrap(node.expression) : node;
const calledName = (node: ts.Expression) => { const callee = unwrap(node); return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ""; };

/** Memoized functions written inside a component that is rebuilt on every
 * update, as "Component.name [dependencies]". Each one keeps the whole render
 * that created it reachable, and two that are replaced at different times keep
 * every earlier render reachable. Functions made by a module-level factory hold
 * only their arguments and are not listed; neither are `[]` callbacks, which
 * are never replaced. This reads syntax only: it is a tripwire for the usual
 * ways of writing the pattern, not an escape analysis. */
export function retainedScopes(source: string): string[] {
  const file = ts.createSourceFile("source.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), found: string[] = [], hooks = new Map<string, string>();
  for (const node of file.statements) if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings))
    for (const { name, propertyName } of node.importClause.namedBindings.elements) if (propertyName) hooks.set(name.text, propertyName.text);

  /** The function an identifier names, when it is declared inside a component. */
  const declared = (id: ts.Identifier): ts.Node | undefined => {
    for (let scope: ts.Node = id.parent; !ts.isSourceFile(scope); scope = scope.parent) {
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
  /** Whether a function created while the memo runs can outlive that run. */
  const escapes = (root: ts.Node): boolean => {
    const outlives = (node: ts.FunctionLikeDeclaration): boolean => {
      let value: ts.Node = node; while (unwrap(value.parent) !== value.parent) value = value.parent;
      // Options of a synchronous call: map(x, { label: () => y }).
      if (ts.isPropertyAssignment(value.parent) && ts.isObjectLiteralExpression(value.parent.parent) && ts.isCallExpression(value.parent.parent.parent)) value = value.parent.parent;
      const parent = value.parent;
      if (ts.isCallExpression(parent) && (parent.expression === value || SYNCHRONOUS.has(calledName(parent.expression)))) return inside(node);
      // A local helper stays local while it is only called.
      const helper = ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name : ts.isFunctionDeclaration(node) ? node.name : undefined;
      if (!helper) return true;
      let kept = false;
      const uses = (use: ts.Node) => {
        if (ts.isIdentifier(use) && use !== helper && use.text === helper.text && !(ts.isPropertyAccessExpression(use.parent) && use.parent.name === use)
          && !(ts.isCallExpression(use.parent) && (use.parent.expression === use || SYNCHRONOUS.has(calledName(use.parent.expression))))) kept = true;
        ts.forEachChild(use, uses);
      };
      uses(root); return kept || inside(node);
    };
    const inside = (scope: ts.Node): boolean => {
      let result = false;
      const visit = (node: ts.Node) => { if (isFunction(node)) result ||= outlives(node); else ts.forEachChild(node, visit); };
      ts.forEachChild(scope, visit); return result;
    };
    return inside(root);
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
      if (argument && (hook === "useCallback" || hook === "useMemo") && !(deps && ts.isArrayLiteralExpression(deps) && !deps.elements.length)) {
        const given = unwrap(argument), value = ts.isIdentifier(given) ? declared(given) : given;
        // useCallback(createThing(x), [x]) passes a finished value, like a factory in useMemo.
        if (value && isFunction(value) && (hook === "useCallback" || escapes(value))) {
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
