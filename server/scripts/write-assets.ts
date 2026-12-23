/** Puts the logo from src/web/brand.ts everywhere else: /assets, the report templates and the script that ports them. */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assetFiles, iconPng, reportLogo } from '../src/web/brand.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
fs.mkdirSync(`${repo}assets`, { recursive: true });
for (const [name, content] of Object.entries(assetFiles())) fs.writeFileSync(`${repo}assets/${name}`, `${content}\n`);
fs.writeFileSync(`${repo}assets/icon-512.png`, await iconPng(512, 22));

const files = [...fs.globSync('plugin/skills/*/*.html', { cwd: repo }), 'plugin/porting/port_skills.py'];
for (const file of files) {
  const old = fs.readFileSync(repo + file, 'utf8');
  const text = old.replace(/<svg [^>]*aria-label="Tern"[^]*?<\/svg>/, () => reportLogo());
  if (text !== old) fs.writeFileSync(repo + file, text);
}
