/**
 * Single-channel worker RPC for the wasm-bindgen filehandler module.
 *
 * Protocol (all messages are plain JS objects):
 *   host → worker  { k: 'call', id: number, m: string, a: unknown[] }
 *   worker → host  { k: 'ev',  n: string, a: unknown[] }   (import callback fired during a call)
 *   worker → host  { k: 'ok',  id: number, v: unknown }    (call succeeded)
 *   worker → host  { k: 'err', id: number, e: string }     (call threw)
 *
 * Because the worker runs every call synchronously and posts all events before
 * posting the ok/err reply, the host's message handler sees events in FIFO order
 * and always processes them before resolving the call promise.  This guarantees
 * that import callbacks (setscopetop, sendtransitiondatachunk, …) are delivered
 * to the service object before the await that triggered the call resumes.
 */

import type { Worker } from 'worker_threads';

// ---------------------------------------------------------------------------
// Shared type definitions
// ---------------------------------------------------------------------------

/** Every import that the WASM module may call back into the host. */
export interface WasmService {
  log: (msg: string) => void;
  outputlog: (msg: string) => void;
  setmetadata: (scopecount: number, varcount: number, timescale: number, timeunit: string) => void;
  setchunksize: (chunksize: bigint, timeend: bigint, timetablelength: bigint) => void;
  sendtransitiondatachunk: (signalid: number, totalchunks: number, chunknum: number, min: number, max: number, data: string) => void;
  sendenumdata: (name: string, data: string) => void;
  sendcompressedtransitiondata: (signalid: number, signalwidth: number, totalchunks: number, chunknum: number, min: number, max: number, compresseddata: Uint8Array, originalsize: number) => void;
}

/** Every export the host may call on the WASM module (all become async over RPC). */
export interface WasmApi {
  /** Instantiate the WASM module in the worker; must be called first. */
  init(module: WebAssembly.Module): Promise<void>;
  /** Set up the file descriptor / in-memory buffer before loadfile. */
  setupFile(fd: number, data?: ArrayBuffer): Promise<void>;

  loadfile(size: bigint, fd: number, loadstatic: boolean, buffersize: number): Promise<string>;
  readbody(): Promise<void>;
  unload(): Promise<void>;
  getparametervalues(signalidlist: Uint32Array): Promise<string>;
  getchildren(id: number): Promise<string>;
  getsignaldata(signalidlist: Uint32Array): Promise<void>;
  getenumdata(netlistidlist: Uint32Array): Promise<void>;
  getvaluesattime(time: bigint, paths: string): Promise<string>;
  searchnetlist(searchquery: string, scopeid: number): Promise<string>;
  loadremotedata(datatype: number, data: Uint8Array): Promise<string>;
}

// ---------------------------------------------------------------------------
// Host-side client factory
// ---------------------------------------------------------------------------

export interface WorkerClient {
  api: WasmApi;
  /** Reject all pending and future calls with the given error (wire to worker 'error'/'exit'). */
  fail: (err: unknown) => void;
}

export function createWorkerClient(worker: Worker, service: WasmService): WorkerClient {
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  let nextId   = 1;
  let failure: unknown = null;

  worker.on('message', (msg: unknown) => {
    if (!msg || typeof msg !== 'object') { return; }
    const m = msg as Record<string, unknown>;

    if (m['k'] === 'ev') {
      // Synchronously deliver the import callback to the service object.
      const name = m['n'] as string;
      const args = m['a'] as unknown[];
      const fn   = (service as unknown as Record<string, unknown>)[name];
      if (typeof fn === 'function') { (fn as (...a: unknown[]) => void)(...args); }

    } else if (m['k'] === 'ok') {
      const entry = pending.get(m['id'] as number);
      if (entry) { pending.delete(m['id'] as number); entry.resolve(m['v']); }

    } else if (m['k'] === 'err') {
      const entry = pending.get(m['id'] as number);
      if (entry) { pending.delete(m['id'] as number); entry.reject(new Error(m['e'] as string)); }
    }
  });

  const fail = (err: unknown): void => {
    failure = err;
    for (const entry of pending.values()) { entry.reject(err); }
    pending.clear();
  };

  /**
   * Build the transfer list for a call: collect any top-level ArrayBuffers in
   * the args array (supports the setup-file ArrayBuffer transfer).
   */
  const getTransfers = (args: unknown[]): ArrayBuffer[] => {
    const transfers: ArrayBuffer[] = [];
    for (const a of args) {
      if (a instanceof ArrayBuffer) { transfers.push(a); }
    }
    return transfers;
  };

  // A Proxy object that turns every property access into an async RPC call.
  const api = new Proxy({} as WasmApi, {
    get(_target, prop: string) {
      // Must NOT be thenable — returning undefined for 'then' prevents Promise
      // resolution from treating this object as a Promise.
      if (prop === 'then') { return undefined; }

      return (...args: unknown[]): Promise<unknown> => {
        if (failure !== null) { return Promise.reject(failure); }
        return new Promise<unknown>((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          const transfers = getTransfers(args);
          worker.postMessage({ k: 'call', id, m: prop, a: args }, transfers);
        });
      };
    },
  });

  return { api, fail };
}
