// Writes or reads addresses.enc by hand, the same way the app does:
//   node addresses.mjs seal addresses.json > addresses.enc
//   node addresses.mjs open addresses.enc
// The key comes from STRUM_KEY.
import { readFileSync } from 'node:fs';
import { readKey, seal, open } from './crypto.mjs';

const [command, path] = process.argv.slice(2);
const key = readKey(process.env.STRUM_KEY);
if (command === 'seal') process.stdout.write(JSON.stringify(seal(key, JSON.parse(readFileSync(path, 'utf8')))));
else if (command === 'open') process.stdout.write(JSON.stringify(open(key, JSON.parse(readFileSync(path, 'utf8'))), null, 2) + '\n');
else {
  console.error('usage: node addresses.mjs seal <list.json> | open <addresses.enc>');
  process.exit(2);
}
