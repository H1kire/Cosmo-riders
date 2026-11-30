import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveQuality } from '../src/rendering/quality/adaptive-quality.ts';
import { createGraphicsSettings } from '../src/rendering/quality/quality-settings.ts';

test('adaptive quality steps down after sustained slow frames and recovers after sustained headroom',()=>{
 const adaptive=new AdaptiveQuality('ultra',16.67);
 let level:'low'|'medium'|'high'|'ultra'='ultra';
 for(let i=0;i<30;i++)level=adaptive.addFrameTime(30);
 assert.equal(level,'high');
 for(let i=0;i<30;i++)level=adaptive.addFrameTime(30);
 assert.equal(level,'medium');
 for(let i=0;i<30;i++)level=adaptive.addFrameTime(8);
 assert.equal(level,'high');
 for(let i=0;i<30;i++)level=adaptive.addFrameTime(8);
 assert.equal(level,'ultra');
});

test('all graphics presets keep adaptive quality disabled by default',()=>{
 for(const preset of ['low','medium','high','ultra'] as const)assert.equal(createGraphicsSettings(preset).adaptiveQuality,false);
});

test('adaptive quality preserves the active geodesic renderer and its page cache',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [presentation,backend,system]=await Promise.all([
  readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(presentation.includes('this.adaptiveQuality.addFrameTime(workloadMs)'));
 assert.ok(presentation.includes('this.graphics=this.applyAdaptiveGraphics(this.requestedGraphics)'));
 assert.ok(backend.includes('body.detail ?? 1'));
 assert.ok(backend.includes('this.geodesicSystem?.drawBody('));
 assert.ok(backend.includes('const settingsKey = JSON.stringify(surfaceSettings)'));
 assert.ok(backend.includes('if (!this.geodesicSystem || settingsKey !== this.geodesicSettingsKey)'));
 assert.ok(backend.includes('this.geodesicSystem?.reconfigureSampleCount(requested)'));
 assert.ok(presentation.includes('geodesicTargetErrorPx:'));
 assert.ok(system.includes('this.pages = new WebGPUSurfacePageCache'));
 assert.ok(system.includes('this.renderer = renderer'));
});
