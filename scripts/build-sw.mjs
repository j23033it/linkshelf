import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Invalidate the shell cache whenever Vite's content-hashed app bundle changes.
const html = await readFile('dist/client/index.html', 'utf8');
const template = await readFile('public/sw.js', 'utf8');
const buildId = createHash('sha256').update(html).update(template).digest('hex').slice(0, 16);
await writeFile('dist/client/sw.js', template.replace('__BUILD_ID__', buildId));
