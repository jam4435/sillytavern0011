import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

export const readEventManifest = () => JSON.parse(readFileSync('src/事件脚本/generated/event-data/manifest.json', 'utf8'));

export function encounterFixtures() {
  const directory = '世界书/金庸群侠传1/世界书';
  const files = readdirSync(directory).filter(name => /^奇遇事件-.*\.yaml$/.test(name));
  const arts = JSON.parse(readFileSync('src/武侠/data/_合并后功法.json', 'utf8')).功法;
  return { arts, entries: files.map(file => ({ file, definition: parse(readFileSync(join(directory, file), 'utf8')) })) };
}
