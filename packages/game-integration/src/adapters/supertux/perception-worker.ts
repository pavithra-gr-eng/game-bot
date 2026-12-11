/**
 * Runs SuperTux screenshot perception on its own thread. Registering a screenshot against level tiles takes from
 * ~100 ms (tracking) to many seconds (finding which level is on screen), which must never block the Harness, the
 * API or hint delivery.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { SuperTuxData } from './manifest';
import { SuperTuxPerception } from './perception';
import type { PerceptionRequest } from './perception-host';

const perception = new SuperTuxPerception(new SuperTuxData((workerData as { dataDir: string }).dataDir));

parentPort!.on('message', (req: PerceptionRequest) => {
  try {
    if (req.op === 'reset') { perception.resetTracking(req.levelId); parentPort!.postMessage({ id: req.id, ok: true }); return; }
    const img = { width: req.img.width, height: req.img.height, rgb: Buffer.from(req.img.rgb.buffer, req.img.rgb.byteOffset, req.img.rgb.byteLength) };
    const result = req.op === 'perceive'
      ? perception.perceive(img, req.levelId)
      : perception.identifyLevel(img, req.levelIds, req.deepLevelId);
    parentPort!.postMessage({ id: req.id, ok: true, result });
  } catch (e) {
    parentPort!.postMessage({ id: req.id, ok: false, error: String((e as Error)?.stack ?? e) });
  }
});
