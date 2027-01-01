import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import ts from 'typescript';
import type { Json } from '../../src/core/util';
import { CONTRACT_SCOPES, inContractScope, type ContractScope } from '../helpers/contract-scope';
import { ROOT, fixture } from '../helpers/mock';

// Every recorded trace must be run by exactly one contract suite.

const SCOPES: Record<string, ContractScope> = CONTRACT_SCOPES;
const SUITE_DIR = join(ROOT, 'test/contract');
const FIXTURE_DIR = join(ROOT, 'test/fixtures/pyvesync');
const SELF = 'coverage';

const manifest: { families: Record<string, { traces: number }> } = fixture('pyvesync/manifest.json');
const families = Object.keys(manifest.families).sort();

const stems = (dir: string, suffix: string) =>
  readdirSync(dir).filter((f) => f.endsWith(suffix)).map((f) => f.slice(0, -suffix.length)).sort();

/** The `contractSuite(...)` calls in a suite file, and whether each is an unconditional top-level statement. */
function suiteCalls(name: string): { call: ts.CallExpression; topLevel: boolean }[] {
  const file = join(SUITE_DIR, `${name}.test.ts`);
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: { call: ts.CallExpression; topLevel: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && /(^|\.)contractSuite$/.test(node.expression.getText())) {
      const parent = node.parent;
      found.push({ call: node, topLevel: ts.isExpressionStatement(parent) && ts.isSourceFile(parent.parent) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The scope name in `CONTRACT_SCOPES['name'].only` or `CONTRACT_SCOPES.name.only`. */
function referencedScope(expr: ts.Expression): string | null {
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'only') return null;
  const entry = expr.expression;
  if (ts.isElementAccessExpression(entry) && entry.expression.getText() === 'CONTRACT_SCOPES') {
    return ts.isStringLiteralLike(entry.argumentExpression) ? entry.argumentExpression.text : null;
  }
  if (ts.isPropertyAccessExpression(entry) && entry.expression.getText() === 'CONTRACT_SCOPES') return entry.name.text;
  return null;
}

describe('pyvesync contract coverage', () => {
  it('lists every fixture family in the manifest', () => {
    const onDisk = stems(FIXTURE_DIR, '.json').filter((f) => f !== 'manifest' && f !== 'devices');
    assert.ok(families.length > 0);
    assert.deepEqual(onDisk, families);
  });

  it('has one suite file per registered scope', () => {
    assert.deepEqual(stems(SUITE_DIR, '.test.ts').filter((f) => f !== SELF), Object.keys(SCOPES).sort());
    for (const [name, scope] of Object.entries(SCOPES)) {
      assert.ok(families.includes(scope.family), `${name}: unknown fixture family ${scope.family}`);
    }
  });

  it('runs each suite file with its registered scope', () => {
    for (const [name, scope] of Object.entries(SCOPES)) {
      const calls = suiteCalls(name);
      assert.equal(calls.length, 1, `${name}.test.ts must contain exactly one contractSuite call`);
      const [{ call, topLevel }] = calls;
      assert.ok(topLevel, `${name}.test.ts must call contractSuite unconditionally at the top level`);
      const [family, opts] = call.arguments;
      assert.ok(family && ts.isStringLiteralLike(family), `${name}: the family must be a string literal`);
      assert.equal(family.text, scope.family, `${name}: wrong family`);

      let only: ts.Expression | null = null;
      if (opts) {
        assert.ok(ts.isObjectLiteralExpression(opts), `${name}: options must be an object literal`);
        for (const prop of opts.properties) {
          assert.ok(!ts.isSpreadAssignment(prop), `${name}: options must not use spreads`);
          if (prop.name.getText().replace(/['"]/g, '') !== 'only') continue;
          assert.ok(ts.isPropertyAssignment(prop), `${name}: write \`only: CONTRACT_SCOPES['${name}'].only\``);
          only = prop.initializer;
        }
      }
      if (scope.only) assert.equal(only && referencedScope(only), name, `${name}: write \`only: CONTRACT_SCOPES['${name}'].only\``);
      else assert.equal(only, null, `${name} is registered for the whole ${scope.family} family`);
    }
  });

  for (const family of families) {
    it(`runs every ${family} trace in exactly one suite`, () => {
      const traces: Json[] = fixture(`pyvesync/${family}.json`).traces;
      assert.equal(traces.length, manifest.families[family].traces, 'trace count differs from the manifest');
      const suites = Object.entries(SCOPES).filter(([, s]) => s.family === family);
      const problems: string[] = [];
      const seen = new Set<string>();
      for (const trace of traces) {
        if (seen.has(trace.id)) problems.push(`${trace.id}: duplicate id`);
        seen.add(trace.id);
        const owners = suites.filter(([, s]) => inContractScope(trace, s.only)).map(([name]) => name);
        if (owners.length !== 1) {
          problems.push(`${trace.id} (${trace.className}): ${owners.length ? `run by ${owners.join(' and ')}` : 'run by no suite'}`);
        }
      }
      assert.deepEqual(problems, []);
    });
  }
});
