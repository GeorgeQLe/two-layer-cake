import { copyFile } from 'node:fs/promises';

for (const name of ['claude', 'openai']) {
  for (const ext of ['ts', 'cts']) {
    await copyFile(`src/adapters/${name}.d.ts.stub`, `dist/adapters/${name}.d.${ext}`);
  }
}
