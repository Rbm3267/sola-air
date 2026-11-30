// Holds skills/sola to the repo: it must be freshly generated, list exactly the
// components and props the package ships, and every example in it must pass the
// same checks a user's design does.

import assert from 'node:assert';
import { describe, it } from 'node:test';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUiManifest } from './ui-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL = path.join(ROOT, 'skills', 'sola');
const PREVIEW = path.join(SKILL, 'scripts', 'preview.mjs');
const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: ROOT });
const read = (rel) => readFileSync(path.join(SKILL, rel), 'utf8').replace(/\r\n/g, '\n');

describe('skills/sola', () => {
  it('is up to date with the repo (run node scripts/build-skill.mjs)', () => {
    const r = run(path.join(ROOT, 'scripts', 'build-skill.mjs'), ['--check']);
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  });

  it('lists exactly the components and props @sola-air-ui/ui ships', () => {
    const ui = readUiManifest(ROOT);
    const ref = read('reference/components.md');
    const listed = [...ref.matchAll(/^### (\w+)$/gm)].map((m) => m[1]).sort();
    assert.deepStrictEqual(listed, Object.keys(ui.subpaths).sort());
    for (const [name, props] of Object.entries(ui.props)) {
      const section = ref.split(`### ${name}\n`)[1].split('\n### ')[0].split('\n## ')[0];
      assert.ok(section.includes(`import ${name} from '${ui.subpaths[name]}';`), `${name} import line`);
      const documented = [...section.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
      assert.deepStrictEqual(documented, props, `${name} props`);
    }
  });

  it('has valid Claude skill and Gemini extension metadata', () => {
    const skill = read('SKILL.md');
    const front = skill.match(/^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n/);
    assert.ok(front, 'SKILL.md frontmatter');
    assert.match(front[1], /^[a-z0-9-]{1,64}$/);
    assert.ok(front[2].length <= 1024, 'description at most 1024 characters');
    const ext = JSON.parse(read('gemini-extension.json'));
    assert.strictEqual(ext.name, front[1]);
    assert.strictEqual(ext.contextFileName, 'GEMINI.md');
    assert.ok(existsSync(path.join(SKILL, 'GEMINI.md')));
    assert.match(ext.mcpServers['sola-mcp'].args.join(' '), /@sola-air-ui\/mcp@\d+\.\d+\.\d+/);
  });

  for (const file of readdirSync(path.join(SKILL, 'examples'))) {
    it(`example ${file} passes the preview check`, () => {
      const r = run(PREVIEW, [path.join(SKILL, 'examples', file), '--check']);
      assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    });
  }

  it('the syntax example in SKILL.md passes the preview check', () => {
    const block = read('SKILL.md').match(/```html\n([\s\S]*?)```/)[1];
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sola-skill-'));
    writeFileSync(path.join(dir, 'syntax.sola'), block);
    const r = run(PREVIEW, [path.join(dir, 'syntax.sola'), '--check']);
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  });

  it('the plugin repo (--repo) holds only Markdown, JSON, the icon and LICENSE, and previews through npm', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sola-plugin-'));
    const r = run(path.join(ROOT, 'scripts', 'build-skill.mjs'), ['--repo', dir]);
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    const listAll = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? listAll(path.join(d, e.name)) : [path.relative(dir, path.join(d, e.name)).split(path.sep).join('/')]);
    const all = listAll(dir).sort();
    for (const f of all) assert.match(f, /(\.md|\.json|\.png)$|^LICENSE$/, `${f} is a type the plugin directory refuses`);
    assert.ok(!all.some((f) => /(^|\/)(AGENTS|CLAUDE|CLAUDE\.local)\.md$/.test(f)), `reserved instruction file in ${all.join(', ')}`);
    assert.ok(!all.some((f) => /vendor|scripts|\.sola$|\.m?js$/.test(f)), all.join(', '));
    const skill = readFileSync(path.join(dir, 'skills/sola-ui/SKILL.md'), 'utf8');
    const version = JSON.parse(readFileSync(path.join(ROOT, 'packages/preview/package.json'), 'utf8')).version;
    assert.ok(skill.includes(`npx -y @sola-air-ui/preview@${version} design.sola`));
    assert.ok(!skill.includes('scripts/preview.mjs'));
    assert.strictEqual(all.filter((f) => f.startsWith('skills/sola-ui/examples/')).length, readdirSync(path.join(SKILL, 'examples')).length);
  });

  it('rejects an unbalanced block and a component that does not exist', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sola-skill-'));
    writeFileSync(path.join(dir, 'broken.sola'), '<script>let a = $state(1);</script>\n{#if a}<p>x</p>\n');
    writeFileSync(path.join(dir, 'fake.sola'), "<script>import Fancy from '@sola-air-ui/ui/fancy';</script><Fancy />\n");
    const broken = run(PREVIEW, [path.join(dir, 'broken.sola')]);
    assert.strictEqual(broken.status, 1);
    assert.match(broken.stderr, /broken\.sola:2:1 {2}SOLA001/);
    const fake = run(PREVIEW, [path.join(dir, 'fake.sola')]);
    assert.strictEqual(fake.status, 1);
    assert.match(fake.stderr, /cannot preview import '@sola-air-ui\/ui\/fancy'/);
  });

  it('handles side-effect imports and escapes </script> in --props JSON', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sola-skill-'));
    const solaPath = path.join(dir, 'sideeffect.sola');
    const outPath = path.join(dir, 'sideeffect.preview.html');
    writeFileSync(
      solaPath,
      "<script>\nimport '@sola-air-ui/tokens/css';\nimport Button from '@sola-air-ui/ui/button';\nexport let label = 'Go';\n</script>\n<Button label={label} />\n"
    );
    const r = run(PREVIEW, [solaPath, '-o', outPath, '--props', '{"label":"</script><script>alert(1)</script>"}']);
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    const html = readFileSync(outPath, 'utf8');
    assert.ok(!html.includes('"</script><script>alert(1)</script>"'), 'raw </script> must not appear unescaped in props');
    assert.ok(html.includes('<\\/script>'), '</script> must be escaped inside inline script');
  });
});

