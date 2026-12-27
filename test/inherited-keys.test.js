import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderDeep, renderString, TemplateError } from '../src/template.js';
import { deleteAt, getAt, planManagedMerge } from '../src/formats/jsonmerge.js';
import { parseTomlValue, TomlDocument, TomlError } from '../src/formats/toml.js';
import { backendFor, getSecret, getSecrets } from '../src/secrets/index.js';

const BIN = fileURLToPath(new URL('../bin/agent-layers.js', import.meta.url));
const INHERITED = ['constructor', 'toString', 'hasOwnProperty', 'valueOf'];

function fileBackend(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-inherited-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const ctx = { paths: { stateDir }, config: { secrets: { backend: 'file' } } };
  const backend = backendFor(ctx);
  assert.equal(backend.id, 'file');
  return { ctx, backend };
}

test('template: an inherited name is an undefined variable', () => {
  for (const name of INHERITED) {
    assert.throws(() => renderString(`{{${name}}}`, { a: 1 }), TemplateError, name);
    assert.throws(() => renderString(`{{a.${name}}}`, { a: { b: 1 } }), TemplateError, `a.${name}`);
    assert.equal(renderString(`{{${name} | "fallback"}}`, {}), 'fallback');
  }
  const missing = [];
  assert.deepEqual(renderDeep({ x: ['{{constructor}}'] }, {}, { source: 's', missing }), { x: ['{{constructor}}'] });
  assert.deepEqual(missing, [{ name: 'constructor', source: 's' }]);
});

test('template: own values with such a name, falsy values and array items still render', () => {
  assert.equal(renderString('{{constructor}} {{a.toString}}', { constructor: 'own', a: { toString: 'nested' } }), 'own nested');
  assert.equal(renderString('{{zero}}|{{no}}|{{empty}}|{{list.length}}', { zero: 0, no: false, empty: '', list: [1, 2] }), '0|false||2');
});

test('jsonmerge: getAt does not return inherited values', () => {
  for (const name of INHERITED) {
    assert.equal(getAt({ a: {} }, [name]), undefined, name);
    assert.equal(getAt({ a: {} }, ['a', name]), undefined, `a.${name}`);
    assert.equal(getAt({ a: { [name]: 1 } }, ['a', name]), 1);
  }
});

test('jsonmerge: deleteAt reports false for an inherited key and removes an own one', () => {
  const obj = { a: { b: 1 } };
  assert.equal(deleteAt(obj, ['a', 'toString']), false);
  assert.deepEqual(obj, { a: { b: 1 } });
  const own = { a: { b: 1, toString: 2 } };
  assert.equal(deleteAt(own, ['a', 'toString']), true);
  assert.deepEqual(own, { a: { b: 1 } });
});

test('jsonmerge: a new managed key with an inherited name is an add without a phantom change', () => {
  const leaf = planManagedMerge({ servers: {} }, { servers: { constructor: 'x' } });
  assert.deepEqual(leaf.changes, [{ op: 'add', path: ['servers', 'constructor'], before: undefined, after: 'x' }]);
  const nested = planManagedMerge({ servers: {} }, { servers: { constructor: { command: 'node' } } });
  assert.deepEqual(nested.changes, [{ op: 'add', path: ['servers', 'constructor', 'command'], before: undefined, after: 'node' }]);
  assert.deepEqual(nested.drift, []);
  assert.equal(nested.result.servers.constructor.command, 'node');
});

test('toml: getValue and hasTable ignore inherited names', () => {
  const doc = new TomlDocument('[a]\nx = 1\n');
  for (const name of INHERITED) {
    assert.equal(doc.getValue([name]), undefined, name);
    assert.equal(doc.getValue(['a', name]), undefined, `a.${name}`);
    assert.equal(doc.hasTable([name]), false, name);
  }
  assert.equal(new TomlDocument('[a]\nconstructor = 1\n').getValue(['a', 'constructor']), 1);
});

test('toml: remove reports false for an inherited key of an inline table and leaves the text alone', () => {
  const text = 'a = {x = 1}\n';
  const doc = new TomlDocument(text);
  assert.equal(doc.remove(['a', 'toString']), false);
  assert.equal(doc.toString(), text);
  assert.equal(doc.remove(['a', 'x']), true);
  assert.equal(doc.getValue(['a', 'x']), undefined);
});

test('secrets: the file store does not report inherited names as stored secrets', (t) => {
  const { ctx, backend } = fileBackend(t);
  backend.set(ctx, 'svc/token', 'placeholder-value');
  for (const name of INHERITED) {
    assert.equal(backend.get(ctx, name), null, name);
    assert.deepEqual(Object.keys(backend.getMany(ctx, [name, 'svc/token'])), ['svc/token'], name);
    assert.equal(backend.delete(ctx, name), false, name);
  }
  assert.equal(backend.get(ctx, 'svc/token'), 'placeholder-value');
  assert.equal(backend.delete(ctx, 'svc/token'), true);
  assert.equal(backend.get(ctx, 'svc/token'), null);
});

test('secrets: a secret stored under such a name can be read and deleted', (t) => {
  const { ctx, backend } = fileBackend(t);
  backend.set(ctx, 'constructor', 'placeholder-value');
  assert.equal(backend.get(ctx, 'constructor'), 'placeholder-value');
  assert.deepEqual(backend.getMany(ctx, ['constructor']), { constructor: 'placeholder-value' });
  assert.equal(backend.delete(ctx, 'constructor'), true);
  assert.equal(backend.get(ctx, 'constructor'), null);
});

test('jsonmerge: deleteAt does not walk through an inherited parent', () => {
  const shared = { inner: 1 };
  const obj = Object.create({ shared });
  assert.equal(deleteAt(obj, ['shared', 'inner']), false);
  assert.deepEqual(shared, { inner: 1 });
});

test('toml: tables and dotted keys with inherited names parse', () => {
  assert.equal(parseTomlValue('constructor.x = 1\n').constructor.x, 1);
  assert.equal(parseTomlValue('[constructor]\nx = 1\n').constructor.x, 1);
  assert.equal(parseTomlValue('[toString.valueOf]\nx = 1\n').toString.valueOf.x, 1);
  assert.equal(parseTomlValue('[[constructor]]\nx = 1\n').constructor[0].x, 1);
  assert.equal(parseTomlValue('[[toString.valueOf]]\nx = 1\n').toString.valueOf[0].x, 1);
  assert.equal(parseTomlValue('a = {constructor.x = 1}\n').a.constructor.x, 1);
  assert.throws(() => parseTomlValue('[constructor]\n[constructor]\n'), TomlError);
});

test('secrets: secrets.map and the backend name ignore inherited names', (t) => {
  assert.throws(() => backendFor({ config: { secrets: { backend: 'constructor' } } }), /unknown secrets backend "constructor"/);
  const { ctx } = fileBackend(t);
  ctx.env = {};
  ctx.config.secrets.map = {};
  ctx.manifestOptions = { secrets: { map: { toString: 'mapped-in-manifest' } } };
  assert.equal(getSecret(ctx, 'constructor'), null);
  assert.deepEqual(Object.keys(getSecrets(ctx, ['constructor'])), []);
});

test('exec: an inherited name is a missing secret and the command does not start', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-inherited-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, '.agent-layers');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'config.jsonc'), '{ "secrets": { "backend": "file" } }');
  const exec = (...args) => {
    const r = spawnSync(process.execPath, [BIN, '--home', home, '--source', path.join(home, 'source'), 'exec', ...args], { encoding: 'utf8', cwd: home });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const probe = 'process.stdout.write(`started ${process.env.PROBE} ${process.argv[1]}`)';
  for (const name of [...INHERITED, '__proto__']) {
    for (const args of [['--env', `PROBE=@@secret:${name}@@`, '--', process.execPath, '-e', probe, 'x'], ['--', process.execPath, '-e', probe, `@@secret:${name}@@`]]) {
      const r = exec(...args);
      assert.equal(r.code, 1, name);
      assert.equal(r.stdout, '', name);
      assert.ok(r.stderr.includes(`missing secret(s): ${name}.`), r.stderr);
    }
  }
  fs.writeFileSync(path.join(stateDir, 'secrets.json'), '{ "constructor": "placeholder-value" }');
  const ok = exec('--env', 'PROBE=@@secret:constructor@@', '--', process.execPath, '-e', probe, '@@secret:constructor@@');
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, 'started placeholder-value placeholder-value');
});

test('secrets check and list: an inherited name that is not stored is missing', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-inherited-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, '.agent-layers');
  const source = path.join(home, 'source');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(path.join(source, 'base', 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'config.jsonc'), '{ "secrets": { "backend": "file" } }');
  fs.writeFileSync(path.join(source, 'agent-layers.jsonc'), '{ "targets": ["claude"] }');
  fs.writeFileSync(path.join(source, 'base', 'mcp', 'svc.jsonc'), '{ "servers": { "svc": { "command": "node", "env": { "A": "${secret:constructor}", "B": "${secret:toString}" } } } }');
  const secrets = (sub) => {
    const r = spawnSync(process.execPath, [BIN, '--home', home, '--source', source, 'secrets', sub], { encoding: 'utf8', cwd: home, env: { ...process.env, NO_COLOR: '1' } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  for (const [sub, code] of [['check', 1], ['list', 0]]) {
    const r = secrets(sub);
    assert.equal(r.code, code, r.out);
    assert.match(r.out, /^constructor +referenced +missing/m);
    assert.match(r.out, /^toString +referenced +missing/m);
    assert.match(r.out, /secrets set constructor ; agent-layers secrets set toString/);
  }
  fs.writeFileSync(path.join(stateDir, 'secrets.json'), '{ "constructor": "placeholder-value", "toString": "placeholder-value" }');
  const stored = secrets('check');
  assert.equal(stored.code, 0, stored.out);
  assert.match(stored.out, /^constructor +referenced +set/m);
  assert.doesNotMatch(stored.out, /missing|placeholder-value/);
});
