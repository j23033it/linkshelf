import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

// Explicit allowlist: never include local tokens, scratch files, node_modules or source maps.
const files = ['manifest.json', 'background.js', 'core.js', 'strings.js', 'popup.html', 'popup.js',
  'options.html', 'options.js', 'style.css', '_locales/ja/messages.json', 'icons/icon-192.png', 'README.md'];
const local = [], central = [];
let offset = 0;
for (const file of files) {
  const name = Buffer.from(file), data = await readFile(new URL(`../extension/${file}`, import.meta.url));
  const checksum = crc32(data), header = Buffer.alloc(30), entry = Buffer.alloc(46);
  // ZIP STORE: no extra dependency, fixed timestamp (1980-01-01), UTF-8 file names.
  header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
  header.writeUInt16LE(33, 12); header.writeUInt32LE(checksum, 14);
  header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26);
  entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x800, 8);
  entry.writeUInt16LE(33, 14); entry.writeUInt32LE(checksum, 16);
  entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(name.length, 28);
  entry.writeUInt32LE(offset, 42);
  local.push(header, name, data); central.push(entry, name);
  offset += header.length + name.length + data.length;
}
const directory = Buffer.concat(central), end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
const { version } = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const out = new URL(`../dist/extension/linkshelf-extension-${version}.zip`, import.meta.url);
await mkdir(new URL('.', out), { recursive: true });
await writeFile(out, Buffer.concat([...local, directory, end]));
console.log(`Created dist/extension/linkshelf-extension-${version}.zip (${files.length} files)`);
