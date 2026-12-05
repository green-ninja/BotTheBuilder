// Checks of the repository itself: the product's name, the API description, the version, the code map.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb } from '../db.js';
import { createApp } from '../server.js';
import { ROOT, TOKEN, start } from './helpers.js';

test('the product is called BotTheBuilder everywhere: in the board, the API reference, the files and the names', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');
  assert.match(read('public/index.html'), /<title>BotTheBuilder<\/title>[\s\S]*<h1 class="brand" aria-label="BotTheBuilder" title="BotTheBuilder">.*<span class="sidebar-label">BotTheBuilder<\/span><\/h1>/);
  assert.match(read('public/docs.html'), /<title>BotTheBuilder API<\/title>/);
  assert.equal(JSON.parse(read('openapi.json')).info.title, 'BotTheBuilder API');
  assert.equal(JSON.parse(read('package.json')).name, 'botthebuilder');
  // The README's first heading is the product's name. A picture of the board may come before it.
  assert.match(read('README.md'), /^(<img [^\n]*\/>\n\n)?# BotTheBuilder\n/);
  assert.equal(read('README.md').match(/^#+ .*$/m)[0], '# BotTheBuilder');
  assert.match(read('AGENT_API.md'), /http:\/\/botthebuilder:8000/);

  // The former name ("PM Tool") and the identifiers derived from it are gone. They may still be named where an
  // upgrade has to recognise them (db.js and db/schema.js), where the rename is recorded (the changelog), and in the tests of both.
  const former = /PM [Tt]ool|(?<![A-Za-z0-9])pm-(tool|harness|repo|data)|PM_URL|(?<![A-Za-z0-9])pm\/\d/;
  const files = ['.env.example', '.dockerignore', 'AGENT_API.md', 'Dockerfile', 'Dockerfile.harness', 'README.md', 'db.js', 'docker-compose.yml', 'harness.py', 'launcher.js', 'openapi.json', 'package.json', 'server.js'];
  for (const folder of ['db', 'docs', 'harness_lib', 'public', 'public/app', 'scripts', 'server', 'test']) files.push(...readdirSync(join(ROOT, folder), { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `${folder}/${entry.name}`));
  const mentioning = files.filter((path) => former.test(read(path)));
  assert.deepEqual(mentioning, ['db.js', 'db/schema.js', 'docs/CHANGELOG.md', 'test/agent.test.js', 'test/database.test.js', 'test/docs.test.js']);
});

test('openapi.json documents exactly the routes the server has', async (t) => {
  const { human } = await start(t);
  const spec = (await human('GET', '/openapi.json')).data;
  const documented = Object.entries(spec.paths)
    .flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`))
    .sort();

  const app = createApp({ db: openDb(':memory:'), token: TOKEN });
  const actual = app.router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) =>
      Object.keys(layer.route.methods).map((method) => `${method.toUpperCase()} ${layer.route.path.replace(/:(\w+)/g, '{$1}')}`),
    )
    .sort();
  assert.deepEqual(documented, actual);

  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      assert.ok(operation.summary && operation.description, `${method} ${path} has a summary and description`);
      const needsToken = path.startsWith('/api/agent');
      assert.equal(Boolean(operation.security?.length), needsToken, `${method} ${path} security matches the server`);
    }
  }

  const docsPage = await human('GET', '/docs');
  assert.equal(docsPage.status, 200);
  assert.match(docsPage.headers.get('content-type'), /^text\/html/);
});

test('the version is the same wherever it is written', () => {
  const read = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
  const { version } = read('package.json');
  const lock = read('package-lock.json');
  const api = read('openapi.json');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual([lock.version, lock.packages[''].version, api.info.version], [version, version, version]);
  // The example of its own answer in the API description carries it too.
  assert.ok(JSON.stringify(api.paths['/openapi.json']).includes(`"version":"${version}"`));
  // The image of the board is built without what only the checks need.
  assert.deepEqual(Object.keys(read('package.json').dependencies), ['express']);
  assert.match(readFileSync(join(ROOT, 'Dockerfile'), 'utf8'), /npm ci --omit=dev/);
  // The push of a ticket's branch to GitHub runs git in this image, over HTTPS: without the list of certificate
  // authorities it cannot check GitHub's certificate, and every push fails.
  assert.match(readFileSync(join(ROOT, 'Dockerfile'), 'utf8'), /apt-get install -y --no-install-recommends git ca-certificates /);
});

test('docs/CODEMAP.md generated section is up to date', () => {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'codemap.js'), '--check'], { stdio: 'pipe' });
});
