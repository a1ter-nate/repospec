import ts from "typescript";

const FILE_WRITE_CALLS = new Set(["appendFileSync", "appendFile", "writeFileSync", "writeFile"]);
const LITERAL_EXPORT = /(?:^|\n)([A-Z][A-Z0-9_]{2,})=/g;

function isGithubEnvPath(expr: ts.Expression, sf: ts.SourceFile): boolean {
  const t = expr.getText(sf);
  return /(?:^|\.)env\.GITHUB_ENV$/.test(t) || /(?:^|\.)env\[["'`]GITHUB_ENV["'`]\]$/.test(t);
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

function literalText(expr: ts.Expression): string | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) return [expr.head.text, ...expr.templateSpans.map((s) => s.literal.text)].join("\u0000");
  return null;
}

function entriesSourceFor(id: ts.Identifier): ts.Expression | null {
  let cur: ts.Node | undefined = id.parent;
  while (cur) {
    if (ts.isForOfStatement(cur) && ts.isVariableDeclarationList(cur.initializer)) {
      const decl = cur.initializer.declarations[0];
      const first = decl && ts.isArrayBindingPattern(decl.name) ? decl.name.elements[0] : undefined;
      if (first && ts.isBindingElement(first) && ts.isIdentifier(first.name) && first.name.text === id.text) {
        const iter = cur.expression;
        if (ts.isCallExpression(iter) && iter.expression.getText() === "Object.entries" && iter.arguments[0]) return iter.arguments[0];
        return null;
      }
    }
    cur = cur.parent;
  }
  return null;
}

function objectKeysOf(expr: ts.Expression, sf: ts.SourceFile): string[] {
  let obj: ts.Expression | undefined = expr;
  if (ts.isIdentifier(expr)) {
    obj = undefined;
    const visit = (n: ts.Node): void => {
      if (obj) return;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === expr.text && n.initializer) {
        obj = n.initializer;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  if (!obj || !ts.isObjectLiteralExpression(obj)) return [];
  return obj.properties.flatMap((p) => {
    if (ts.isShorthandPropertyAssignment(p)) return [p.name.text];
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return [p.name.text];
    return [];
  });
}

export function githubEnvExportNames(call: ts.CallExpression, sf: ts.SourceFile): string[] {
  const [target, content] = call.arguments;
  if (!FILE_WRITE_CALLS.has(calleeName(call)) || !target || !content || !isGithubEnvPath(target, sf)) return [];
  const names: string[] = [];
  const text = literalText(content);
  if (text !== null) {
    for (const m of text.matchAll(LITERAL_EXPORT)) if (m[1]) names.push(m[1]);
  }
  if (ts.isTemplateExpression(content) && content.head.text === "") {
    const firstSpan = content.templateSpans[0];
    if (firstSpan && firstSpan.literal.text.startsWith("=") && ts.isIdentifier(firstSpan.expression)) {
      const source = entriesSourceFor(firstSpan.expression);
      if (source) names.push(...objectKeysOf(source, sf));
    }
  }
  return names;
}
