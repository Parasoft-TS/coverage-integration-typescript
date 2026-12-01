import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceManifest = await readFile(join(root, 'package.json'));
const source = JSON.parse(sourceManifest);
const version = source.version;
assert.match(version, /^\d+\.\d+\.\d+$/, 'Release builds require a stable source version.');
const folderName = `${source.name}-${version}`;
const release = join(root, 'releases');
execFileSync(process.execPath, [join(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' });
const temporary = await mkdtemp(join(tmpdir(), 'coverage-stable-package-'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const location = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(location));
    else {
      assert.ok(entry.isFile(), 'Release files must not be symbolic links.');
      result.push(location);
    }
  }
  return result;
}

try {
  const output = join(temporary, 'output');
  const bundle = join(output, folderName);
  await mkdir(output);
  await mkdir(bundle);
  const inputs = ['dist', 'examples', 'coverage-integration.properties.example', 'README.md', 'SECURITY.md'];
  assert.deepEqual([...source.files].sort(), [...inputs].sort(), 'Review changes to the release file allowlist.');
  for (const input of inputs) await cp(join(root, input), join(bundle, input), { recursive: true });
  const metadata = JSON.parse(sourceManifest);
  assert.equal(metadata.version, version);
  assert.deepEqual(metadata.dependencies, { properties: '1.2.1' });
  assert.equal(metadata.bundleDependencies, undefined);
  assert.equal(metadata.overrides, undefined);
  delete metadata.scripts;
  delete metadata.devDependencies;
  await writeFile(join(bundle, 'package.json'), `${JSON.stringify(metadata, null, 2)}\n`);
  const expected = (await files(bundle)).map(file => relative(bundle, file).replaceAll('\\', '/')).sort();
  for (const file of ['dist/index.js', 'dist/index.d.ts', 'dist/playwright.js', 'dist/playwright.d.ts', 'dist/global-setup.js', 'dist/global-setup.d.ts', 'dist/logging.js', 'dist/logging.d.ts']) {
    assert.ok(expected.includes(file), `Missing compiled public export: ${file}`);
  }
  for (const file of expected) {
    if (file === 'README.md' || file === 'package.json') continue;
    assert.equal(hash(await readFile(join(bundle, file))), hash(await readFile(join(root, file))), file);
  }
  const npmCLI = process.env.npm_execpath;
  assert.ok(npmCLI, 'Run this command through npm run build:release.');
  const [packed] = JSON.parse(execFileSync(process.execPath, [npmCLI, 'pack', '--ignore-scripts', '--json', '--pack-destination', temporary], {
    cwd: bundle,
    encoding: 'utf8',
  }));
  assert.equal(packed.name, source.name);
  assert.equal(packed.version, version);
  assert.equal(packed.filename, `${folderName}.tgz`);
  assert.deepEqual(packed.files.map(file => file.path).sort(), expected);
  const candidate = join(temporary, packed.filename);
  const verification = join(temporary, 'verification');
  await mkdir(verification);
  execFileSync('tar', ['-xzf', candidate, '-C', verification], { stdio: 'inherit' });
  const unpacked = join(verification, 'package');
  assert.deepEqual((await files(unpacked)).map(file => relative(unpacked, file).replaceAll('\\', '/')).sort(), expected);
  for (const file of expected) assert.equal(hash(await readFile(join(unpacked, file))), hash(await readFile(join(bundle, file))), file);
  assert.ok(!expected.some(file => /\.(tgz|zip|key)$|experimental-firefox|node_modules/.test(file)));
  assert.ok((await readFile(join(root, 'package.json'))).equals(sourceManifest), 'Source metadata changed during release packaging.');
  await mkdir(release, { recursive: true });
  const destination = join(release, `${source.name}.tgz`);
  await cp(candidate, destination);
  const checksum = hash(await readFile(destination));
  const checksums = [];
  for (const filename of (await readdir(release)).sort()) {
    if (filename === `${source.name}.tgz`
      || (filename.startsWith(`${source.name}-`) && /^\d+\.\d+\.\d+\.tgz$/.test(filename.slice(source.name.length + 1)))) {
      checksums.push(`${hash(await readFile(join(release, filename)))}  ${filename}`);
    }
  }
  await writeFile(join(release, 'SHA256SUMS.txt'), checksums.join('\n') + '\n');
  await rm(join(release, `${folderName}.zip`), { force: true });
  console.log(`Created ${destination}`);
  console.log(`SHA256 ${checksum}`);
  console.log('Verified: compiled stable package, no nested archive, no build hooks, no alpha code.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
