import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** What the code of each folder may import, besides its own folder. AGENTS.md (Layers) says what each is for. */
const BASE = ['config.js', 'utils', 'integrations'];
/** @type {Record<string, string[]>} */
const MAY_IMPORT = {
  'config.js': [],
  utils: BASE,
  integrations: BASE,
  'thread-context': BASE,
  views: BASE,
  chat: [...BASE, 'views'],
  agent: [...BASE, 'views', 'chat', 'thread-context'],
  jobs: [...BASE, 'views'],
  mcp: [...BASE, 'views', 'agent'],
  listeners: [...BASE, 'views', 'chat', 'thread-context', 'agent', 'mcp'],
  scripts: [...BASE, 'agent', 'mcp'],
  'app.js': [...BASE, 'agent', 'jobs', 'mcp', 'listeners'],
};
const NOT_SOURCE = new Set(['tests', 'node_modules', 'data', 'dist']);

/** The folder, or the file at the top, a path belongs to. @param {string} file */
const layerOf = (file) => file.split('/')[0];

/** Every source file with the source files it imports; types named in comments do not count. */
function imports() {
  const files = readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && !NOT_SOURCE.has(e.name))
    .flatMap((e) =>
      e.isDirectory()
        ? readdirSync(join(ROOT, e.name), { recursive: true }).map((f) => join(e.name, String(f)))
        : [e.name],
    )
    .filter((f) => f.endsWith('.js'));
  return new Map(
    files.map((file) => {
      const code = readFileSync(join(ROOT, file), 'utf-8').replace(/^\s*(\/\*\*|\*|\/\/).*$/gm, '');
      const found = [...code.matchAll(/(?:\bfrom|\bimport|\bimport\()\s*'(\.[^']+\.js)'/g)];
      return [file, found.map((m) => normalize(join(dirname(file), m[1])))];
    }),
  );
}

describe('architecture', () => {
  const graph = imports();

  it('imports only point the way AGENTS.md says', () => {
    const wrong = [];
    for (const [file, targets] of graph) {
      const from = layerOf(file);
      assert.ok(MAY_IMPORT[from], `${file}: say in MAY_IMPORT and AGENTS.md what ${from} may import`);
      for (const target of targets) {
        assert.ok(graph.has(target), `${file} imports ${target}, which is no source file`);
        const to = layerOf(target);
        if (to !== from && !MAY_IMPORT[from].includes(to)) wrong.push(`${file} -> ${target}`);
      }
    }
    assert.deepStrictEqual(wrong, []);
  });

  it('has no import cycles', () => {
    /** @type {Set<string>} */
    const done = new Set();
    /** @param {string} file @param {string[]} path */
    const visit = (file, path) => {
      const at = path.indexOf(file);
      assert.ok(at < 0, `cycle: ${[...path.slice(at), file].join(' -> ')}`);
      if (done.has(file)) return;
      for (const target of graph.get(file) ?? []) visit(target, [...path, file]);
      done.add(file);
    };
    for (const file of graph.keys()) visit(file, []);
    assert.ok(done.size > 50, `read ${done.size} files of ${relative(process.cwd(), ROOT) || '.'}`);
  });
});
