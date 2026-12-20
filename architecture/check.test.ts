import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import test, {type TestContext} from 'node:test';
import {inspect} from './check.ts';

const policy = JSON.parse(readFileSync(join(import.meta.dirname, 'buildthrough.json'), 'utf8'));
const implementation = 'function combineMatrices(values: number[]) {\n' +
  '  const sorted = values.slice().sort((x,y) => y - x);\n' +
  '  const positive = sorted.filter(value => value > 0);\n' +
  '  const squares = positive.map(value => value * value);\n' +
  '  return squares.reduce((a,b) => a + b, 0);\n}';

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'arch-'));
  t.after(() => rmSync(cwd, {force:true, recursive:true}));
  const git = (...args: string[]) => execFileSync('git', args, {cwd}).toString().trim();
  git('init','-q');
  const snapshot = (changes: Record<string,string|null>) => {
    for (const [file, text] of Object.entries(changes)) {
      const path = join(cwd, file);
      mkdirSync(dirname(path), {recursive:true});
      if (text == null) rmSync(path);
      else writeFileSync(path, text);
    }
    git('add','-A');
    return git('write-tree');
  };
  return {snapshot, cwd, check: (a:string,b:string) => inspect(cwd, a, b, policy, join(cwd,'.git/cache')).findings};
}

test('existing debt passes, removed debt cannot return, extra copies fail', t => {
  const {snapshot,check} = setup(t);
  const a = snapshot({'core/pairs.ts': implementation, 'other.ts': implementation});
  const b = snapshot({'core/new.ts': 'export const flag = 1;'});
  assert.deepEqual(check(a,b), []);
  const c = snapshot({'other.ts':null});
  assert.deepEqual(check(b,c), []);
  assert.match(check(c,b)[0].message, /Repeated/);
  const d = snapshot({'other.ts': implementation, 'copy.ts': implementation.replace('combineMatrices','renamed')});
  assert.equal(check(a,d).length, 1);
});

test('rejects new dependencies, competing owners, retired files and project switches', t => {
  const {snapshot,check} = setup(t);
  const a = snapshot({'core/good.ts': '// import "../builder/dom.js"'});
  const b = snapshot({'core/bad.ts': 'export * from "../builder/dom.js"; import("./composition.js");\n' +
    'if (projectId === "fixture") throw Error();\n' + implementation, 'core/composition.ts': ''});
  assert.equal(check(a,b).length, 5);
  assert.deepEqual(check(b,a), []);
});

test('Python copies ignore comments and names, source is never executed', t => {
  const {snapshot,check} = setup(t);
  const code = 'raise RuntimeError()\ndef norm(xs):\n' +
    '    a = [x * x for x in xs if x > 0]\n    b = sorted(a)\n' +
    '    c = [x for x in b if x < 42]\n    return sum(c) / max(1, len(c))\n';
  const a = snapshot({'src/a.py':code});
  const b = snapshot({'src/b.py':code.replace('norm', 'renamed') + '# note\n'});
  assert.match(check(a,b)[0].message,/Repeated/);
  const c = snapshot({'src/b.py':'if True:\n'});
  assert.match(check(b,c)[0].message,/line/);
});

test('uses the index even when the working file is different', t => {
  const {snapshot,cwd} = setup(t);
  snapshot({'core/composition.ts':'export const x = 1;'});
  rmSync(join(cwd,'core/composition.ts'));
  const r = spawnSync(process.execPath,[join(import.meta.dirname,'check.ts'),'--staged','--policy',
    join(import.meta.dirname,'buildthrough.json')], {cwd, encoding:'utf8'});
  assert.equal(r.status,1);
  assert.match(r.stderr,/Use core\/pairs/);
});

test('even a short competing implementation is rejected, a call site is fine', t => {
  const {snapshot, check} = setup(t);
  const a = snapshot({'core/pairs.ts': 'export const evaluateSelection = () => true;'});
  const b = snapshot({'builder/x.ts': 'import {evaluateSelection} from "../core/pairs.js"; evaluateSelection();'});
  const c = snapshot({'builder/x.ts': 'const evaluateSelection = () => true;'});
  assert.deepEqual(check(a,b), []);
  assert.equal(check(b,c).length, 1);
});

test('PR answers must be visible and are required for code only', t => {
  const {snapshot,cwd} = setup(t);
  const base = snapshot({'doc.md': 'first'});
  const docs = snapshot({'doc.md': 'second'});
  const head = snapshot({'source.js': 'export const x = 1;'});
  const file = join(cwd,'description');
  const run = (ref:string) => spawnSync(process.execPath,[join(import.meta.dirname,'check.ts'),
    '--base',base,'--head',ref,'--description',file], {cwd}).status;
  const body = 'Responsibility: source.js\nReplaces: no previous constant\nReason: exported for reuse';
  writeFileSync(file, '<!--\n' + body + '\n-->');
  assert.equal(run(head),1);
  assert.equal(run(docs),0);
  writeFileSync(file,body);
  assert.equal(run(head),0);
});
