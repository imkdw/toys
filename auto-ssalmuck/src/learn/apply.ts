import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, type Settings } from '../config.ts';
import { applyChanges, parseChanges } from './changes.ts';

const path = join(ROOT, 'config', 'settings.json');
const changes = parseChanges(readFileSync(0, 'utf8'));
const settings = JSON.parse(readFileSync(path, 'utf8')) as Settings;
writeFileSync(path, `${JSON.stringify(applyChanges(settings, changes), null, 2)}\n`);
console.log(`${changes.length}건 반영`);
