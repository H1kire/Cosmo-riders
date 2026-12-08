import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Planet Preview is a separate Vite entry and is reachable from the start screen', async () => {
  const [index, config, page, script] = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../vite.config.ts', import.meta.url), 'utf8'),
    readFile(new URL('../planet-preview.html', import.meta.url), 'utf8'),
    readFile(new URL('../lab/planet-preview.ts', import.meta.url), 'utf8')
  ]);
  assert.match(index, /id="open-planet-preview"[^>]+href="\.\/planet-preview\.html"/);
  assert.match(config, /planetPreview:\s*'planet-preview\.html'/);
  assert.match(page, /id="planet-preview-canvas"/);
  assert.match(page, /id="planet-preset"/);
  assert.match(page, /src="\.\/lab\/planet-preview\.ts"/);
  assert.match(script, /new Solar3DView\(canvas\)/);
  assert.match(script, /createSolarSystemBodyCatalog\(\)/);
  assert.match(script, /view\.render\(world, world\.bodyStates/);
});

test('Planet Preview reuses the shared procedural renderer and disposes its resources', async () => {
  const script = await readFile(new URL('../lab/planet-preview.ts', import.meta.url), 'utf8');
  assert.match(script, /new PhysicsWorldClient\(createSolarSystemBodyCatalog\(\)\)/);
  assert.match(script, /view\.focusOn\(id, world\)/);
  assert.match(script, /adaptiveQuality: false/);
  assert.match(script, /view\?\.dispose\(\)/);
  assert.match(script, /world\.dispose\(\)/);
});
