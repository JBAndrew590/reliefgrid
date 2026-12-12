import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const dist = resolve(here, 'node_modules/mermaid/dist');
const origin = 'http://mermaid.test';
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(p => /\.(md|markdown|mmd|mermaid)$/i.test(p));
const diagrams = [];
for (const path of files) {
  const source = await readFile(resolve(root, path), 'utf8');
  if (/\.(mmd|mermaid)$/i.test(path)) {
    diagrams.push({ path, line: 1, source });
    continue;
  }
  let fence = null;
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const match = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) {
      if (match) fence = { marker: match[1], mermaid: /^mermaid(?:\s|$)/i.test(match[2].trim()), line: index + 1, body: [] };
    } else if (match && match[1][0] === fence.marker[0] && match[1].length >= fence.marker.length && !match[2].trim()) {
      if (fence.mermaid) diagrams.push({ path, line: fence.line, source: fence.body.join('\n') });
      fence = null;
    } else if (fence.mermaid) fence.body.push(line);
  }
  if (fence?.mermaid) throw new Error(path + ':' + fence.line + ': unclosed Mermaid fence');
}
if (!diagrams.length) throw new Error('No Mermaid diagrams discovered; refusing a vacuous pass.');

const browser = await chromium.launch({ headless: true });
let failures = 0;
try {
  const context = await browser.newContext();
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' });
    const file = resolve(dist, '.' + decodeURIComponent(url.pathname));
    if (!file.startsWith(dist + sep) || !/\.(m?js)$/.test(file)) return route.abort();
    try {
      await route.fulfill({ contentType: 'text/javascript', body: await readFile(file) });
    } catch {
      await route.fulfill({ status: 404, body: 'Not found' });
    }
  });
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(async () => {
    const { default: mermaid } = await import('/mermaid.esm.min.mjs');
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
    window.mermaidValidator = mermaid;
    // A negative control ensures invalid syntax cannot silently pass.
    let rejected = false;
    try { await mermaid.parse('flowchart LR\n A -->'); } catch { rejected = true; }
    if (!rejected) throw new Error('Mermaid parser did not reject invalid syntax');
  });
  for (const diagram of diagrams) {
    try {
      const parsed = await page.evaluate(async source => {
        const result = await window.mermaidValidator.parse(source);
        if (!result || !result.diagramType) throw new Error('Parser returned no diagram type');
        return result.diagramType;
      }, diagram.source);
      console.log('PASS ' + diagram.path + ':' + diagram.line + ' (' + parsed + ')');
    } catch (error) {
      failures++;
      console.error('FAIL ' + diagram.path + ':' + diagram.line + ': ' + error.message);
    }
  }
} finally {
  await browser.close();
}
console.log(diagrams.length + ' diagram(s) checked; ' + failures + ' failure(s).');
if (failures) process.exitCode = 1;
