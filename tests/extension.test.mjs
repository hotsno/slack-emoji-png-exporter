import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  allocateUniquePngFilename,
  getUrlExtension,
  inferEmojiNameFromUrl,
  normalizeAdminEmojiList,
  normalizeEmojiList,
  parseLocalConfigWorkspaces,
  sanitizeFilename,
} from '../src/emoji-utils.js';
import { computeRenderBox, isPngBytes } from '../src/png-converter.js';
import { buildZipBytes, crc32 } from '../src/zip-builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('manifest.json is valid MV3 and all referenced assets exist', () => {
  const manifestPath = path.join(ROOT, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.action?.default_popup);
  assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));

  for (const iconPath of Object.values(manifest.icons)) {
    const fullPath = path.join(ROOT, iconPath);
    assert.ok(fs.existsSync(fullPath), `Missing icon: ${iconPath}`);
    const bytes = fs.readFileSync(fullPath);
    assert.equal(isPngBytes(bytes), true, `Icon is not valid PNG: ${iconPath}`);
  }
});

test('normalizeEmojiList resolves alias chains, skips cycles, and detects animated GIFs', () => {
  const normalized = normalizeEmojiList({
    party_parrot: 'https://emoji.slack-edge.com/T123/party_parrot/abc.gif',
    shipit: 'https://emoji.slack-edge.com/T123/shipit/def.png',
    parrot_alias: 'alias:party_parrot',
    chained_alias: 'alias:parrot_alias',
    cycle_a: 'alias:cycle_b',
    cycle_b: 'alias:cycle_a',
    builtin_alias: 'alias:smile',
  });

  assert.deepEqual(
    normalized.map((e) => e.name),
    ['chained_alias', 'parrot_alias', 'party_parrot', 'shipit']
  );

  const parrot = normalized.find((e) => e.name === 'party_parrot');
  assert.equal(parrot.isAnimated, true);
  assert.equal(parrot.isAlias, false);
  assert.equal(parrot.ext, 'gif');

  const chained = normalized.find((e) => e.name === 'chained_alias');
  assert.equal(chained.isAlias, true);
  assert.equal(chained.aliasTarget, 'parrot_alias');
  assert.equal(chained.url, parrot.url);
  assert.equal(chained.isAnimated, true);

  const shipit = normalized.find((e) => e.name === 'shipit');
  assert.equal(shipit.isAnimated, false);
  assert.equal(shipit.ext, 'png');
});

test('normalizeAdminEmojiList handles paginated adminList entries', () => {
  const result = normalizeAdminEmojiList([
    { name: 'doge', url: 'https://emoji.slack-edge.com/T1/doge/1.jpg', is_alias: 0 },
    { name: 'shibe', is_alias: 1, alias_for: 'doge' },
  ]);

  assert.equal(result.length, 2);
  assert.equal(result[0].name, 'doge');
  assert.equal(result[1].name, 'shibe');
  assert.equal(result[1].url, 'https://emoji.slack-edge.com/T1/doge/1.jpg');
});

test('parseLocalConfigWorkspaces extracts valid Slack teams and tokens', () => {
  const raw = JSON.stringify({
    teams: {
      T001: {
        id: 'T001',
        name: 'Acme Corp',
        domain: 'acme',
        url: 'https://acme.slack.com',
        token: 'xoxc-123456',
      },
      T002: {
        id: 'T002',
        name: 'No Token Team',
      },
    },
  });

  const workspaces = parseLocalConfigWorkspaces(raw);
  assert.equal(workspaces.length, 1);
  assert.deepEqual(workspaces[0], {
    id: 'T001',
    name: 'Acme Corp',
    domain: 'acme',
    url: 'https://acme.slack.com/',
    token: 'xoxc-123456',
  });
});

test('filename sanitization and collision deduplication', () => {
  assert.equal(sanitizeFilename(':party/parrot:'), 'party_parrot');
  assert.equal(sanitizeFilename('CON'), 'CON_emoji');
  assert.equal(sanitizeFilename('...'), 'emoji');
  assert.equal(getUrlExtension('https://emoji.slack-edge.com/T1/a/hash.WEBP?v=1'), 'webp');
  assert.equal(
    inferEmojiNameFromUrl('https://emoji.slack-edge.com/T123/fast_parrot/98765.gif'),
    'fast_parrot'
  );

  const used = new Set();
  assert.equal(allocateUniquePngFilename('Cat', used), 'Cat.png');
  assert.equal(allocateUniquePngFilename('cat', used), 'cat_2.png');
  assert.equal(allocateUniquePngFilename('CAT', used), 'CAT_3.png');
});

test('computeRenderBox preserves original dimensions or centers inside square canvas', () => {
  assert.deepEqual(computeRenderBox(200, 100, 0), {
    canvasWidth: 200,
    canvasHeight: 100,
    drawX: 0,
    drawY: 0,
    drawWidth: 200,
    drawHeight: 100,
  });

  assert.deepEqual(computeRenderBox(200, 100, 128), {
    canvasWidth: 128,
    canvasHeight: 128,
    drawX: 0,
    drawY: 32,
    drawWidth: 128,
    drawHeight: 64,
  });
});

test('zip-builder produces a valid ZIP archive verified by Python zipfile', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);

  const iconBytes = fs.readFileSync(path.join(ROOT, 'icons/icon16.png'));
  const zipBytes = buildZipBytes([
    { name: 'party_parrot.png', data: iconBytes },
    { name: '日本語_emoji.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
  ]);

  const tmpZip = path.join(ROOT, '.tmp-test-emojis.zip');
  fs.writeFileSync(tmpZip, zipBytes);

  try {
    const out = execFileSync(
      'python3',
      [
        '-c',
        `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    bad = zf.testzip()
    assert bad is None, f"Corrupt entry: {bad}"
    names = zf.namelist()
    print("|".join(names))
    assert len(zf.read("party_parrot.png")) == int(sys.argv[2])
    assert zf.read("日本語_emoji.png") == b"\\x89PNG"
`,
        tmpZip,
        String(iconBytes.length),
      ],
      { encoding: 'utf8' }
    ).trim();

    assert.equal(out, 'party_parrot.png|日本語_emoji.png');
  } finally {
    if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
  }
});
