import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './helpers.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const destination = tempDir('fed-package-');
const npm = process.env.npm_execpath;
assert(npm, 'Run through npm run check:package');
const [archive] = JSON.parse(execFileSync(process.execPath, [npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', destination], { cwd: repo, encoding: 'utf8' }));
const paths = new Set(archive.files.map(f => f.path));
for (const name of ['package.json', 'README.md', 'NOTICE', 'LICENSE', 'SECURITY.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'bin/near.mjs', 'bin/far.mjs', 'extensions/federation.mjs']) assert(paths.has(name), `Missing ${name}`);
execFileSync('tar', ['-xzf', archive.filename], { cwd: destination });
const root = join(destination, 'package');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const headings = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split(/\r?\n/).filter(line => line.startsWith('## '));
if (headings[0] === '## Unreleased') {
  assert(!headings.includes(`## ${version}`), `Unreleased changes cannot reuse published version ${version}`);
}
const { parseConfig } = await import(pathToFileURL(join(root, 'src/config.mjs')));
const examples = new Map();
for (const file of paths) {
  assert(/^(?:(?:src|bin|extensions)\/[\w./-]+\.mjs|docs\/[\w./-]+\.md|examples\/[\w./-]+\.json|assets\/[\w./-]+\.(?:svg|png|gif|webp)|package\.json|[A-Z]+(?:\.md)?)$/.test(file), `Unexpected file: ${file}`);
  const text = readFileSync(join(root, file), 'utf8');
  assert(!/(?:[A-Z]:[\\/]Users[\\/]|\/home\/[^/\s]+\/Developer\/Personal|\.ts\.net\b|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i.test(text), `Private data in ${file}`);
  if (file.startsWith('examples/')) {
    const config = parseConfig(text);
    const group = dirname(file);
    if (!examples.has(group)) examples.set(group, new Map());
    assert(!examples.get(group).has(config.self));
    examples.get(group).set(config.self, config);
  }
}
// Relative links and images in the packaged Markdown have to lead to something that is packaged too.
for (const file of paths) {
  if (!file.endsWith('.md')) continue;
  const prose = readFileSync(join(root, file), 'utf8').replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1/gm, '').replace(/`[^`\n]*`/g, '');
  for (const [, inline, attribute, reference] of prose.matchAll(/\]\(<?([^)\s>]+)|\b(?:src|href)="([^"]+)"|^\[[^\]\n]+\]:[ \t]*(\S+)/gm)) {
    const target = inline ?? attribute ?? reference;
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) continue; // external, or a heading of the same file
    const linked = posix.join(posix.dirname(file), decodeURIComponent(target.split(/[?#]/)[0])).replace(/\/$/, '');
    assert(paths.has(linked) || [...paths].some(p => p.startsWith(`${linked}/`)), `Broken link in ${file}: ${target}`);
  }
}
assert(examples.size >= 2, 'Include at least two example networks');
for (const hosts of examples.values()) {
  for (const config of hosts.values()) for (const [name, peer] of Object.entries(config.peers)) {
    const other = hosts.get(name)?.peers[config.self];
    assert(other && other.connect !== peer.connect, `Expected exactly one dialler: ${config.self} and ${name}`);
  }
}
const plugin = await import(pathToFileURL(join(root, 'extensions/federation.mjs')));
assert.equal(typeof plugin.default, 'function');
console.log(`${archive.filename}: ${paths.size} files, ${examples.size} example networks, extension imports without the checkout`);
