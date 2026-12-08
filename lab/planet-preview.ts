import { PhysicsWorldClient } from '../src/wasm/physics/physics-world-client.ts';
import { createSolarSystemBodyCatalog } from '../src/physics/solar-system.ts';
import { Solar3DView } from '../src/presentation/solar-3d.ts';

const canvas = document.getElementById('planet-preview-canvas') as HTMLCanvasElement | null;
const presetSelect = document.getElementById('planet-preset') as HTMLSelectElement | null;
const status = document.getElementById('preview-status');
const resetButton = document.getElementById('preview-reset');
const backLink = document.getElementById('preview-back');

let world: PhysicsWorldClient | null = null;
let view: Solar3DView | null = null;
let animationFrame = 0;
let activePreset = 'earth';
let disposed = false;

function setStatus(message: string, state: 'loading' | 'ready' | 'error' = 'loading'): void {
  if (!status) return;
  status.textContent = message;
  status.dataset.state = state;
}

function selectPlanet(id: string): void {
  if (!world || !view || !world.bodies.has(id)) return;
  activePreset = id;
  const body = world.bodies.get(id)!;
  view.focusOn(id, world);
  setStatus(`${body.name} · процедурная поверхность и атмосферные эффекты активны`, 'ready');
}

async function startPreview(): Promise<void> {
  if (!canvas || !presetSelect) {
    setStatus('Страница предпросмотра не содержит обязательных элементов.', 'error');
    return;
  }

  try {
    setStatus('Инициализация физического каталога планет…');
    world = new PhysicsWorldClient(createSolarSystemBodyCatalog());
    await world.initialize({ fixedStepSeconds: 60, maxSubSteps: 2000 });
    if (disposed) return;

    setStatus('Запуск WebGPU и процедурного генератора…');
    view = new Solar3DView(canvas);
    await view.ready;
    if (disposed) return;

    window.dispatchEvent(new CustomEvent('graphics-settings-change', {
      detail: { preset: 'high', adaptiveQuality: false }
    }));
    selectPlanet(presetSelect.value || activePreset);

    const draw = (): void => {
      if (disposed || !world || !view) return;
      try {
        view.render(world, world.bodyStates, world.simulationTimeSeconds, null);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`Ошибка рендеринга: ${message}`, 'error');
        return;
      }
      animationFrame = requestAnimationFrame(draw);
    };
    draw();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(`Не удалось запустить Planet Preview: ${message}`, 'error');
  }
}

presetSelect?.addEventListener('change', () => selectPlanet(presetSelect.value));
resetButton?.addEventListener('click', () => {
  if (!view || !world) return;
  view.home();
  selectPlanet(activePreset);
});
backLink?.addEventListener('click', () => {
  disposed = true;
  cancelAnimationFrame(animationFrame);
});

window.addEventListener('pagehide', () => {
  disposed = true;
  cancelAnimationFrame(animationFrame);
  view?.dispose();
  if (world) void world.dispose();
}, { once: true });

void startPreview();
