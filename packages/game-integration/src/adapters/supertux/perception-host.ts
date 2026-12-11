/**
 * Async front for SuperTux perception. Perception runs on a worker thread so the Harness event loop (API, chat,
 * hints, key sampling) is never blocked by screenshot registration. If the worker cannot be started (for example
 * inside a bundle that does not ship the worker file), perception runs inline instead and a warning is logged.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createLogger } from '@gaa/shared';
import type { RgbImage } from '../../native/windows-bridge';
import type { SuperTuxData } from './manifest';
import { SuperTuxPerception, type CameraState, type PerceivedScene } from './perception';

const log = createLogger('supertux.perception');

type Img = { width: number; height: number; rgb: Uint8Array };
export type PerceptionRequest =
  | { id: number; op: 'perceive'; img: Img; levelId: string }
  | { id: number; op: 'identify'; img: Img; levelIds: string[]; deepLevelId?: string }
  | { id: number; op: 'reset'; levelId?: string };
type Reply = { id: number; ok: boolean; result?: unknown; error?: string };
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

export class PerceptionHost {
  private worker?: Worker;
  private inline?: SuperTuxPerception;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private readonly data: SuperTuxData) {
    const file = fileURLToPath(new URL('./perception-worker.ts', import.meta.url));
    if (process.env.SUPERTUX_PERCEPTION_INLINE !== '1' && existsSync(file)) {
      try {
        // Under tsx the parent's execArgv carries the TypeScript loader; the worker needs it too.
        this.worker = new Worker(file, { workerData: { dataDir: data.dataDir }, execArgv: process.execArgv });
        this.worker.unref();
        this.worker.on('message', (m: Reply) => {
          const p = this.pending.get(m.id);
          if (!p) return;
          this.pending.delete(m.id);
          if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
        });
        this.worker.on('error', (e) => this.fallBack(`worker error: ${String(e)}`));
        this.worker.on('exit', (code) => { if (this.worker) this.fallBack(`worker exited (${code})`); });
      } catch (e) {
        this.fallBack(`worker could not start: ${String(e)}`);
      }
    } else {
      this.inline = new SuperTuxPerception(data);
    }
  }

  get threaded(): boolean { return !!this.worker; }

  private fallBack(reason: string): void {
    log.warn('Perception runs inline (it may slow the assistant down)', { reason });
    this.worker = undefined;
    this.inline ??= new SuperTuxPerception(this.data);
    for (const [, p] of this.pending) p.reject(new Error(reason));
    this.pending.clear();
  }

  private send<T>(req: DistributiveOmit<PerceptionRequest, 'id'>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker!.postMessage({ ...req, id });
    });
  }

  private static img(i: RgbImage): Img { return { width: i.width, height: i.height, rgb: i.rgb }; }

  async perceive(img: RgbImage, levelId: string): Promise<PerceivedScene> {
    if (!this.worker) return this.inline!.perceive(img, levelId);
    return this.send<PerceivedScene>({ op: 'perceive', img: PerceptionHost.img(img), levelId });
  }

  async identifyLevel(img: RgbImage, levelIds: string[], deepLevelId?: string): Promise<{ levelId: string; camera: CameraState } | undefined> {
    if (!this.worker) return this.inline!.identifyLevel(img, levelIds, deepLevelId);
    return this.send({ op: 'identify', img: PerceptionHost.img(img), levelIds, deepLevelId });
  }

  resetTracking(levelId?: string): void {
    if (this.worker) void this.send({ op: 'reset', levelId }).catch(() => {});
    else this.inline?.resetTracking(levelId);
  }

  close(): void {
    const w = this.worker;
    this.worker = undefined;
    void w?.terminate();
  }
}
