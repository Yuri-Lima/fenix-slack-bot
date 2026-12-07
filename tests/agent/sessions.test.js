import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { sweepConversations } from '../../agent/sessions.js';

describe('sweepConversations', () => {
  it('deletes conversations nobody continued for a day, and folders left empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fenix-sessions-'));
    const file = (/** @type {string} */ path, /** @type {number} */ hoursOld) => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), '{}');
      const at = Date.now() / 1000 - hoursOld * 3600;
      utimesSync(join(dir, path), at, at);
    };
    symlinkSync(join(dir, 'gone'), join(dir, 'dangling'));
    file('-opt-fenix/old.jsonl', 26);
    file('-opt-fenix/new.jsonl', 23);
    file('-opt-fenix/old/subagents/a.jsonl', 40);
    assert.strictEqual(sweepConversations(dir), 2);
    assert.ok(existsSync(join(dir, '-opt-fenix/new.jsonl')));
    assert.ok(!existsSync(join(dir, '-opt-fenix/old')));
    assert.strictEqual(sweepConversations(join(dir, 'missing')), 0);
  });
});
