/**
 * Worker entry point (dist/worker.js).
 *
 * Receives RPC messages from the host (see wasm_rpc.ts) and dispatches them
 * synchronously to the wasm-bindgen–generated module.  Import callbacks fired
 * during WASM execution are posted back as 'ev' messages; the final result is
 * posted as 'ok' or 'err'.  Because messages are FIFO, all events arrive at
 * the host before the Promise for the triggering call resolves.
 */
import * as fs from 'fs';
import { parentPort } from 'worker_threads';

// Populated once WASM is instantiated via the 'init' RPC call.
let wasmMemory: WebAssembly.Memory | undefined;

// File state — set by the 'setupFile' RPC call before loadfile() is called.
let localFd: number         = 0;
let localFileData: Uint8Array | undefined;

// The single fs shim the Rust WasmFileReader calls.
function fsreadptrLocal(fd: number, offset: bigint, ptr: number, length: number): number {
  const byteOffset = Number(offset);
  const memView    = new Uint8Array(wasmMemory!.buffer);

  if (localFileData !== undefined) {
    const available = Math.min(length, localFileData.byteLength - byteOffset);
    if (available <= 0) { return 0; }
    memView.set(localFileData.subarray(byteOffset, byteOffset + available), ptr);
    return available;
  }

  // Local file: write directly from disk into WASM linear memory.
  return fs.readSync(localFd || fd, memView, ptr, length, byteOffset);
}

// ---------------------------------------------------------------------------
// Set up the vaporviewHost global BEFORE initSync is called so the WASM
// instantiation can resolve its imports.
// ---------------------------------------------------------------------------
(globalThis as unknown as Record<string, unknown>)['vaporviewHost'] = {
  log: (msg: string) => {
    parentPort!.postMessage({ k: 'ev', n: 'log', a: [msg] });
  },
  outputlog: (msg: string) => {
    parentPort!.postMessage({ k: 'ev', n: 'outputlog', a: [msg] });
  },
  // fsreadptr is handled locally — no IPC round-trip.
  fsreadptr: (fd: number, offset: bigint, ptr: number, length: number): number => {
    return fsreadptrLocal(fd, offset, ptr, length);
  },
  setmetadata: (scopecount: number, varcount: number, timescale: number, timeunit: string) => {
    parentPort!.postMessage({ k: 'ev', n: 'setmetadata', a: [scopecount, varcount, timescale, timeunit] });
  },
  setchunksize: (chunksize: bigint, timeend: bigint, timetablelength: bigint) => {
    parentPort!.postMessage({ k: 'ev', n: 'setchunksize', a: [chunksize, timeend, timetablelength] });
  },
  sendtransitiondatachunk: (signalid: number, totalchunks: number, chunknum: number, min: number, max: number, data: string) => {
    parentPort!.postMessage({ k: 'ev', n: 'sendtransitiondatachunk', a: [signalid, totalchunks, chunknum, min, max, data] });
  },
  sendenumdata: (name: string, data: string) => {
    parentPort!.postMessage({ k: 'ev', n: 'sendenumdata', a: [name, data] });
  },
  sendcompressedtransitiondata: (signalid: number, signalwidth: number, totalchunks: number, chunknum: number, min: number, max: number, compresseddata: Uint8Array, originalsize: number) => {
    // The Uint8Array is a view into WASM linear memory — slice it immediately
    // before the call returns and WASM might reuse that region.
    const copy = compresseddata.slice();
    parentPort!.postMessage(
      { k: 'ev', n: 'sendcompressedtransitiondata', a: [signalid, signalwidth, totalchunks, chunknum, min, max, copy, originalsize] },
      [copy.buffer],
    );
  },
};

// ---------------------------------------------------------------------------
// wasm-bindgen glue module (resolved at bundle time by esbuild).
// globalThis.vaporviewHost must be set before this is first used.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const wbg = require('../../target/wasm-bindgen/filehandler.js') as Record<string, (...args: unknown[]) => unknown>;

// ---------------------------------------------------------------------------
// RPC dispatch table
// ---------------------------------------------------------------------------
type RpcHandler = (...args: unknown[]) => unknown;

const handlers: Record<string, RpcHandler> = {
  init: (module: unknown) => {
    const out = wbg['initSync']({ module }) as { memory?: WebAssembly.Memory };
    wasmMemory = out.memory;
  },

  setupFile: (fd: unknown, data?: unknown) => {
    localFd       = (fd as number) ?? 0;
    localFileData = data !== undefined ? new Uint8Array(data as ArrayBuffer) : undefined;
  },

  loadfile:   (size: unknown, fd: unknown, loadstatic: unknown, buffersize: unknown) =>
                wbg['loadfile'](size as bigint, fd as number, loadstatic as boolean, buffersize as number),
  readbody:   () => wbg['readbody'](),
  unload:     () => wbg['unload'](),

  getparametervalues: (signalidlist: unknown) => wbg['getparametervalues'](signalidlist as Uint32Array),
  getchildren:        (id: unknown) => wbg['getchildren'](id as number),
  getsignaldata:      (signalidlist: unknown) => wbg['getsignaldata'](signalidlist as Uint32Array),
  getenumdata:        (netlistidlist: unknown) => wbg['getenumdata'](netlistidlist as Uint32Array),
  getvaluesattime:    (time: unknown, paths: unknown) => wbg['getvaluesattime'](time as bigint, paths as string),
  searchnetlist:      (searchquery: unknown, scopeid: unknown) => wbg['searchnetlist'](searchquery as string, scopeid as number),
  loadremotedata:     (datatype: unknown, data: unknown) => wbg['loadremotedata'](datatype as number, data as Uint8Array),
};

// ---------------------------------------------------------------------------
// Message loop
// ---------------------------------------------------------------------------
parentPort!.on('message', (msg: unknown) => {
  if (!msg || typeof msg !== 'object') { return; }
  const m = msg as Record<string, unknown>;
  if (m['k'] !== 'call') { return; }

  const id      = m['id'] as number;
  const method  = m['m']  as string;
  const args    = m['a']  as unknown[];
  const handler = handlers[method];

  if (!handler) {
    parentPort!.postMessage({ k: 'err', id, e: `Unknown method: ${method}` });
    return;
  }

  try {
    const result = handler(...args);
    parentPort!.postMessage({ k: 'ok', id, v: result ?? null });
  } catch (e: unknown) {
    parentPort!.postMessage({ k: 'err', id, e: String(e) });
  }
});
