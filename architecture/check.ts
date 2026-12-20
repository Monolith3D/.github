import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync, renameSync} from 'node:fs';
import {join, posix} from 'node:path';
import {parseArgs} from 'node:util';
import ts from 'typescript';

type Location = [string, number];
type Facts = {names: Location[], functions: [string, string, number][], imports: Location[], strings: Location[],
  lists: [string[], number][], branches?: Location[], error?: string};
type Rule = {files: string, message: string, dependency?: string, literal?: string, list?: string,
  retired?: boolean, owner?: string, projectBranch?: boolean};
type Tree = Map<string, string>;
type Finding = {key: string, file: string, line: number, message: string};

const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const maxBuffer = 128 * 1024 * 1024;
const helper = join(import.meta.dirname, 'python_ast.py');
const source = /\.(?:py|[cm]?[jt]sx?)$/i;
const excluded = /(^|\/)(?:node_modules|dist|vendor|__pycache__|fixtures?|__tests__|tests?)(\/|$)|(^|\/)test_[^/]+\.py$|(?:\.min|\.test|\.spec|\.generated|_test|\.d)\.[^.]+$/i;

function script(text: string, name: string): Facts {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest);
  const out: Facts = {names: [], functions: [], imports: [], strings: [], lists: []};
  const printer = ts.createPrinter({removeComments: true});
  function walk(n: ts.Node) {
    const line = () => file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1;
    if (ts.isFunctionDeclaration(n) && n.name) out.names.push([n.name.text, line()]);
    if (ts.isVariableDeclaration(n) && n.initializer &&
        (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)))
      out.names.push([n.name.getText(file), line()]);
    if (ts.isStringLiteralLike(n) && n.text.length < 160) out.strings.push([n.text, line()]);
    if (ts.isBinaryExpression(n) && ['===','!==','==','!='].includes(n.operatorToken.getText(file))) {
      for (const [a,b] of [[n.left,n.right],[n.right,n.left]]) {
        if (ts.isStringLiteralLike(b) && b.text && /^(?:projectId|datasetId|project\.id|dataset\.id)$/.test(a.getText(file)))
          (out.branches ??= []).push([b.text, line()]);
      }
    }
    if (ts.isArrayLiteralExpression(n)) {
      const values = n.elements.filter(ts.isStringLiteralLike).map(e => e.text);
      if (values.length > 1) out.lists.push([values, line()]);
    }
    const spec = ts.isImportDeclaration(n) || ts.isExportDeclaration(n) ? n.moduleSpecifier :
      ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(n.expression) && n.expression.text === 'require') ? n.arguments[0] :
      ts.isExternalModuleReference(n) ? n.expression : undefined;
    if (spec && ts.isStringLiteralLike(spec)) out.imports.push([spec.text, line()]);
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) ||
         ts.isFunctionExpression(n)) && n.body && ts.isBlock(n.body) && n.body.statements.length >= 3) {
      const code = printer.printNode(ts.EmitHint.Unspecified, n.body, file);
      if (code.length >= 180) out.functions.push([digest(code), n.name?.getText(file) ?? 'function', line()]);
    }
    ts.forEachChild(n, walk);
  }
  walk(file);
  return out;
}

function git(cwd: string, args: string[], input?: string) {
  return execFileSync('git', args, {cwd, input, maxBuffer});
}

function tree(cwd: string, ref: string): Tree {
  if (!/^[0-9a-f]{40,64}$/.test(ref)) throw Error('Expected a resolved Git object ID');
  const files: Tree = new Map();
  for (const row of git(cwd, ['ls-tree', '-rz', ref]).toString().split('\0')) {
    if (!row.startsWith('100')) continue;
    const i = row.indexOf('\t'), name = row.slice(i + 1);
    if (source.test(name) && !excluded.test(name)) files.set(name, row.slice(0, i).split(' ')[2]);
  }
  return files;
}

// Only regular Git blobs are inspected. No checkout, imports, build scripts or filters from the target.
function facts(cwd: string, files: Map<string, string>, cache?: string) {
  const result = new Map<string, Facts>();
  const pending: [string, string][] = [];
  if (cache) mkdirSync(cache, {recursive: true, mode: 0o700});
  for (const [key, file] of files) {
    const path = cache && join(cache, key);
    if (path && existsSync(path)) result.set(key, JSON.parse(readFileSync(path, 'utf8')));
    else pending.push([key, file]);
  }
  function put(key: string, value: Facts) {
    result.set(key, value);
    if (cache) {
      const path = join(cache, key), tmp = path + '.' + process.pid;
      writeFileSync(tmp, JSON.stringify(value), {mode: 0o600});
      renameSync(tmp, path);
    }
  }
  for (let offset = 0; offset < pending.length; offset += 64) {
    const chunk = pending.slice(offset, offset + 64);
    const data = git(cwd, ['cat-file', '--batch'], chunk.map(([id]) => id.split('.')[0] + '\n').join(''));
    const py: string[] = [], keys: string[] = [];
    let at = 0;
    for (const [key, file] of chunk) {
      const end = data.indexOf(10, at);
      const [id, type, size] = data.toString('utf8', at, end).split(' ');
      if (type !== 'blob' || !key.startsWith(id + '.') || !/^\d+$/.test(size)) throw Error('Unreadable blob');
      at = end + 1;
      const text = data.toString('utf8', at, at + Number(size));
      at += Number(size) + 1;
      if (file.endsWith('.py')) { py.push(text); keys.push(key); }
      else put(key, script(text, file));
    }
    if (py.length) {
      const parsed: Facts[] = JSON.parse(execFileSync('python3', ['-I', helper],
        {input: JSON.stringify(py), encoding: 'utf8', maxBuffer}));
      keys.forEach((key, i) => put(key, parsed[i]));
    }
  }
  return result;
}

const keyOf = (file: string, id: string) => id + posix.extname(file);
function findings(files: Tree, data: Map<string, Facts>, rules: Rule[]) {
  const out: Finding[] = [], bodies = new Map<string, Finding[]>();
  const matchers = rules.map(r => ({rule: r, applies: new RegExp(r.files),
    pattern: new RegExp(r.dependency ?? r.literal ?? r.list ?? r.owner ?? '')}));
  for (const [file, id] of files) {
    const f = data.get(keyOf(file, id))!;
    if (f.error) out.push({key: 'parse:' + file + id, file, line: 1, message: f.error});
    for (const [hash, name, line] of f.functions) {
      const group = bodies.get(hash) ?? [];
      group.push({key: 'copy:' + hash, file, line, message: name});
      bodies.set(hash, group);
    }
    for (const {rule: r, applies, pattern} of matchers) {
      if (!applies.test(file)) continue;
      function hit(line: number, value: string) {
        out.push({file, line, message: r.message, key: JSON.stringify([file, r.message, value])});
      }
      if (r.projectBranch) for (const [value, line] of f.branches ?? []) hit(line, value);
      if (r.retired) hit(1, file);
      if (r.dependency) for (const [spec, line] of f.imports) {
        const path = spec.startsWith('.') && !file.endsWith('.py') ? posix.join(posix.dirname(file), spec) : spec;
        if (pattern.test(path)) hit(line, path);
      }
      if (r.literal) for (const [value, line] of f.strings) if (pattern.test(value)) hit(line, value);
      if (r.list) for (const [values, line] of f.lists) {
        if (values.filter(v => pattern.test(v)).length >= 2) hit(line, JSON.stringify(values));
      }
      if (r.owner) for (const [name, line] of f.names) if (pattern.test(name)) hit(line, name);
    }
  }
  for (const group of bodies.values()) if (group.length > 1) {
    for (const item of group) out.push({...item, message: 'Repeated function body. Compare ' +
      group.filter(x => x !== item).slice(0, 3).map(x => x.file + ':' + x.line).join(', ')});
  }
  return out;
}

export function inspect(cwd: string, base: string, head: string, rules: Rule[], cacheRoot?: string) {
  const before = tree(cwd, base), after = tree(cwd, head);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(f => before.get(f) !== after.get(f));
  if (!changed.length) return {changed, findings: []};
  const blobs = new Map<string, string>();
  for (const files of [before, after]) for (const [file, id] of files) blobs.set(keyOf(file, id), file);
  const version = digest(Buffer.concat([readFileSync(import.meta.filename), readFileSync(helper), Buffer.from(ts.version)]));
  const data = facts(cwd, blobs, cacheRoot && join(cacheRoot, version));
  const counts = new Map<string, number>();
  for (const {key} of findings(before, data, rules)) counts.set(key, (counts.get(key) ?? 0) + 1);
  const delta = findings(after, data, rules).sort((a,b) => Number(changed.includes(a.file)) - Number(changed.includes(b.file)))
    .filter(({key}) => {
      const old = counts.get(key) ?? 0;
      if (!old) return true;
      counts.set(key, old - 1);
      return false;
    });
  return {changed, findings: delta};
}

if (import.meta.main) {
  const {values: v} = parseArgs({options: {repo: {type: 'string', default: '.'}, base: {type: 'string'},
    head: {type: 'string'}, policy: {type: 'string'}, description: {type: 'string'}, cache: {type: 'string'}, staged: {type: 'boolean'}}});
  const resolve = (ref: string) => git(v.repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{tree}']).toString().trim();
  const base = v.staged && !existsHead(v.repo) ? git(v.repo, ['mktree'], '').toString().trim() : resolve(v.base ?? 'HEAD');
  const head = v.staged ? git(v.repo, ['write-tree']).toString().trim() : resolve(v.head ?? 'HEAD');
  const rules: Rule[] = v.policy ? JSON.parse(readFileSync(v.policy, 'utf8')) : [];
  const result = inspect(v.repo, base, head, rules, v.cache);
  for (const f of result.findings.slice(0, 25)) console.error(JSON.stringify(f.file) + ':' + f.line + ' ' + f.message);
  if (result.findings.length) process.exitCode = 1;
  if (result.changed.length && v.description) {
    const body = readFileSync(v.description, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    for (const field of ['Responsibility', 'Replaces', 'Reason']) {
      if (!new RegExp('^' + field + ':[ \t]*\\S.{6,}$', 'im').test(body)) {
        console.error('Explain the change in the PR with a line starting with ' + field + ':');
        process.exitCode = 1;
      }
    }
  }
  console.log('Architecture: ' + result.changed.length + ' changed source files, ' + result.findings.length + ' new findings');
}

function existsHead(cwd: string) {
  try { git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']); return true; } catch { return false; }
}
