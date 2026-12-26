import assert from 'node:assert';
import { describe, it } from 'node:test';
import { config } from '../../config.js';
import { pluginFiles } from '../../scripts/cursor-plugin.js';
import { TOOL_POLICY } from '../../utils/safety-gate.js';

config.mcp.publicUrl = 'https://fenix.example.com';
const files = pluginFiles();
const texts = Object.entries(files).filter(([path]) => /\.mdc?$/.test(path));

describe('cursor plugin', () => {
  it('has the parts Cursor looks for, each file with its name and description', () => {
    assert.deepStrictEqual(Object.keys(files).sort(), [
      '.cursor-plugin/marketplace.json',
      'README.md',
      'fenix/.cursor-plugin/plugin.json',
      'fenix/agents/fenix.md',
      'fenix/mcp.json',
      'fenix/rules/fenix.mdc',
      'fenix/skills/fenix-build/SKILL.md',
      'fenix/skills/fenix-flaky/SKILL.md',
      'fenix/skills/fenix-server/SKILL.md',
    ]);
    for (const [path, text] of texts.filter(([p]) => p !== 'README.md')) {
      const head = /^---\n([\s\S]+?)\n---\n\n\S/.exec(text)?.[1] ?? '';
      assert.match(head, /^description: ".+"$/m, path);
      const folder = /skills\/([^/]+)\//.exec(path)?.[1];
      if (folder) assert.ok(head.includes(`name: "${folder}"`), path);
    }
  });

  it("connects to this deployment's endpoint and holds no token", () => {
    assert.deepStrictEqual(JSON.parse(files['fenix/mcp.json']), {
      mcpServers: { fenix: { url: 'https://fenix.example.com/mcp' } },
    });
    assert.ok(!/authorization|bearer/i.test(Object.values(files).join('\n')));
  });

  it('names only tools a signed-in MCP client has, and none that changes anything', () => {
    const named = new Set(
      texts.flatMap(([, t]) => [...t.matchAll(/`((?:teamcity|youtrack|repo|host)_\w+)`/g)].map((m) => m[1])),
    );
    assert.ok(named.size > 15);
    for (const name of named) {
      assert.ok(TOOL_POLICY[name]?.who.includes('mcp'), `${name} is not served to MCP clients`);
      assert.strictEqual(TOOL_POLICY[name].changes, 'none', name);
    }
  });

  it('leaves out what holds only in Slack', () => {
    for (const [path, text] of texts) {
      assert.ok(!/Confirm button|time it was sent|attach_files|undefined|\$\{/.test(text), path);
    }
  });
});
