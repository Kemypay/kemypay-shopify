import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { VERSION } from '../src/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// SHA-256 (first 16 hex) of words that must never appear in a public file. The words are not written here.
const FORBIDDEN = new Set(['7f9f0fee24a32d38', '32c002a10b29b0e3', 'e0cdb825437213f3', '6fc5dc837b912078', '697e7458abc07661', 'e112c4b7454aa135', '95a5bde3268419e6', 'cb4043b2b7f31179', '7584adda721543c1']);
// Same for regional positioning words (the product is worldwide).
const REGIONAL = new Set(['3f5053b3ae70794b', '6f0831d7a692ac8d', 'fb667a38e1128727', 'ec27fc4a6f37992f']);
const fingerprint = (w) => createHash('sha256').update(w).digest('hex').slice(0, 16);
const TEXT = new Set(['.js', '.jsx', '.json', '.md', '.html', '.css', '.toml', '.txt', '.yml', '.yaml', '']);

function publishedFiles(dir = root) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.git', 'data', 'OPEN_QUESTIONS.md'].includes(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...publishedFiles(full));
    else if (TEXT.has(extname(name))) out.push(full);
  }
  return out;
}

describe('repository', () => {
  it('has the same version in package.json, src/version.js and the changelog', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(VERSION, pkg.version);
    assert.match(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), new RegExp(`## ${pkg.version.replace(/\./g, '\\.')} — `));
  });

  it('publishes no provider name, no regional positioning and no other e-mail than hi@kemypay.com', () => {
    for (const file of publishedFiles()) {
      const text = readFileSync(file, 'utf8');
      const lower = text.toLowerCase();
      const words = lower.match(/[a-z0-9]+(?:\.[a-z0-9]+)*/g) ?? [];
      const hits = words.filter((w) => FORBIDDEN.has(fingerprint(w)));
      assert.deepEqual(hits, [], `${relative(root, file)} names a provider`);
      assert.deepEqual(words.filter((w) => REGIONAL.has(fingerprint(w))), [], `${relative(root, file)}: worldwide positioning only`);
      const emails = (text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [])
        .filter((e) => !e.endsWith('@example.com') && !e.endsWith('.example'));
      for (const email of emails) assert.equal(email, 'hi@kemypay.com', `${relative(root, file)}: ${email}`);
      assert.ok(!/sk_(test|live)_(?!fake_)[A-Za-z0-9]{6,}/.test(text), `${relative(root, file)}: real-looking secret key`);
    }
  });

  it('keeps OPEN_QUESTIONS.md out of Git', () => {
    // Internal notes are never tracked (works in a fresh clone too, where .git/info/exclude is empty).
    assert.equal(execFileSync('git', ['ls-files', 'OPEN_QUESTIONS.md'], { cwd: root, encoding: 'utf8' }).trim(), '');
  });
});
