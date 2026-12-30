import * as vscode from 'vscode';
import { promisify } from 'util';
import { Worker } from 'worker_threads';
import * as fs from 'fs';

import type { EnumQueueEntry, SignalId, ValueChangeDataChunk, CompressedValueChangeDataChunk, EnumDataChunk, WaveformDumpMetadata } from '../common/types';
import type { VaporviewDocumentDelegate } from './viewer_provider';
import { type NetlistItem, createScope, createVar } from './tree_view';
import type { WaveformFileParser, NetlistSearchResult } from './document';
import type { ValuesAtTimeResult } from '../../packages/vaporview-api/types';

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

// #region fsWrapper
interface fsWrapper {
  type: 'nodeFs' | 'workspace';
  loadStatic: boolean;
  fd: number;
  fileSize: number;
  bufferSize: number;
  fileData?: Uint8Array;
  loadFile: (uri: vscode.Uri, fileType: string) => void;
  readSlice: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number) => number;
  close: (fd: number) => void | Promise<void>;
}

const createNodeFsWrapper = (): fsWrapper => {
  const wrapper: fsWrapper = {
    type: 'nodeFs',
    loadStatic: false,
    fd: 0,
    fileSize: 0,
    bufferSize: 60 * 1024,
    loadFile: async (uri: vscode.Uri, fileType: string) => {
      const open                 = promisify(fs.open);
      const stats                = fs.statSync(uri.fsPath);
      wrapper.fd                 = await open(uri.fsPath, 'r');
      wrapper.fileSize           = stats.size;
      const fstMaxStaticLoadSize = vscode.workspace.getConfiguration('vaporview').get('fstMaxStaticLoadSize');
      const maxStaticSize        = Number(fstMaxStaticLoadSize) * 1048576;
      wrapper.loadStatic         = (stats.size < maxStaticSize);

      // For VCD files, we stream the file, so we want to use a larger buffer size
      // For FST files, we want to use Rust's default buffer size of 8192 bytes,
      // but we don't care about buffer size if we statically load the file
      if (fileType === 'fst' && wrapper.loadStatic === false) {
        wrapper.bufferSize = 8192;
      }
    },
    readSlice: fs.readSync,
    close: promisify(fs.close)
  };
  return wrapper;
};

const createWorkspaceFsWrapper = (): fsWrapper => {
  const wrapper: fsWrapper = {
    type: "workspace",
    loadStatic: true,
    fd: 0,
    fileSize: 0,
    bufferSize: 60 * 1024,
    loadFile: async (uri: vscode.Uri, fileType: string) => {
      const stats      = await vscode.workspace.fs.stat(uri);
      wrapper.fileData = await vscode.workspace.fs.readFile(uri);
      wrapper.fileSize = stats.size;
    },
    readSlice: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number) => {
      buffer.set(wrapper.fileData!.subarray(position, position + length), offset);
      return length;
    },
    close: (fd: number) => {}
  };
  return wrapper;
};

// Adapted from the VScode hex editor extension source
export const getFsWrapper = async (uri: vscode.Uri): Promise<fsWrapper> => {
  if (uri.scheme === "file") {
    try {
      const fileStats = await fs.promises.stat(uri.fsPath);
      if (fileStats.isFile()) {
        return createNodeFsWrapper();
      }
    } catch { /* probably not node.js, or file does not exist */  }
  }
  return createWorkspaceFsWrapper();
};

// #region WaveformSource
// The parts of loading that differ between a local/virtual file and a remote surfer server.
// Everything else (worker, RPC, netlist, parameters, search) is shared in WasmFormatHandler.
type LogFn = (message: string) => void;

export interface WaveformSource {
  loadNetlist(wasmApi: WasmApi, uri: vscode.Uri, logOutputChannel: LogFn): Promise<void>;
  loadBody(wasmApi: WasmApi, uri: vscode.Uri, logOutputChannel: LogFn): Promise<boolean>;
  getSignalData(wasmApi: WasmApi, signalIdList: SignalId[], logOutputChannel: LogFn): Promise<void>;
  close(): void | Promise<void>;
}

// #region LocalFileSource
export class LocalFileSource implements WaveformSource {

  constructor(
    private fileType: string,
    private fileReader: fsWrapper
  ) {}
  static async create(uri: vscode.Uri, fileType: string): Promise<LocalFileSource> {
    return new LocalFileSource(fileType, await getFsWrapper(uri));
  }

  async loadNetlist(wasmApi: WasmApi, uri: vscode.Uri, logOutputChannel: LogFn): Promise<void> {
    logOutputChannel("Using " + this.fileReader.type + " - Loading " + this.fileType + " file: " + uri.fsPath);
    await this.fileReader.loadFile(uri, this.fileType);

    if (this.fileReader.type === 'nodeFs') {
      await wasmApi.setupFile(this.fileReader.fd);
    } else {
      // Workspace / virtual-FS path.
      // Transfer ownership of the ArrayBuffer to the worker — zero extra copies.
      const buf = this.fileReader.fileData!.buffer as ArrayBuffer;
      await wasmApi.setupFile(0, buf);
    }

    if (this.fileType === 'fst' && this.fileReader.loadStatic === false) {
      const fstMaxStaticLoadSize = vscode.workspace.getConfiguration('vaporview').get('fstMaxStaticLoadSize');
      logOutputChannel(
        uri.fsPath + ' is larger than the max static load size of ' + fstMaxStaticLoadSize +
        ' MB. File will be loaded dynamically. Configure max load size in the settings menu');
    }

    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "Parsing Netlist for " + uri.fsPath,
      cancellable: false
    }, async () => {
      await wasmApi.loadfile(BigInt(this.fileReader.fileSize), this.fileReader.fd, this.fileReader.loadStatic, this.fileReader.bufferSize);
    });
  }

  async loadBody(wasmApi: WasmApi, uri: vscode.Uri): Promise<boolean> {
    if (this.fileType === 'vcd') {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Parsing Waveforms for " + uri.fsPath,
        cancellable: false
      }, async () => {
        await wasmApi.readbody();
      });
    } else {
      await wasmApi.readbody();
    }
    return this.fileType !== 'fst';
  }

  async getSignalData(wasmApi: WasmApi, signalIdList: SignalId[]): Promise<void> {
    wasmApi.getsignaldata(new Uint32Array(signalIdList));
  }

  close(): void | Promise<void> {
    const fd = this.fileReader.fd;
    if (fd === 0) { return; }
    this.fileReader.fd = 0;
    return this.fileReader.close(fd);
  }
}

// #region SurferRemoteSource
// Must match the data_type values in libsurfer.rs SurferRemote::loadremotedata
enum RemoteDataType {
  Hierarchy = 0,
  TimeTable = 1,
  Signals = 2,
  Status = 3, // get_status has no real use in the extension but is here for completeness
}

const REMOTE_REQUEST_TIMEOUT_MS = 120_000;

export class SurferRemoteSource implements WaveformSource {

  constructor(private serverUrl: string, private bearerToken?: string) {}

  // Fetches a surfer server route and hands the whole response body to the WASM parser.
  // Returns the remote filename for Status, and an empty string otherwise.
  private async loadRemoteData(wasmApi: WasmApi, logOutputChannel: LogFn, dataType: RemoteDataType, path: string): Promise<string> {
    const headers: Record<string, string> = {};
    if (this.bearerToken) {
      headers['Authorization'] = `Bearer ${this.bearerToken}`;
    }
    // A server that accepts the connection but never answers would otherwise hang the load forever.
    let data: Uint8Array;
    try {
      const response = await fetch(`${this.serverUrl}/${path}`, { headers, signal: AbortSignal.timeout(REMOTE_REQUEST_TIMEOUT_MS) });
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      data = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      const errorMsg = timedOut
        ? `Timed out after ${REMOTE_REQUEST_TIMEOUT_MS} ms waiting for the remote server`
        : error instanceof Error ? error.message : String(error);
      logOutputChannel("Failed to connect to remote server: " + errorMsg);
      throw timedOut ? new Error(errorMsg, { cause: error }) : error;
    }
    return wasmApi.loadremotedata(dataType, data);
  }

  async loadNetlist(wasmApi: WasmApi, _uri: vscode.Uri, logOutputChannel: LogFn): Promise<void> {
    logOutputChannel("Connecting to remote server: " + this.serverUrl);
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "Connecting to remote server " + this.serverUrl,
      cancellable: false
    }, async () => {
      await this.loadRemoteData(wasmApi, logOutputChannel, RemoteDataType.Hierarchy, 'get_hierarchy');
    });
  }

  async loadBody(wasmApi: WasmApi, _uri: vscode.Uri, logOutputChannel: LogFn): Promise<boolean> {
    await this.loadRemoteData(wasmApi, logOutputChannel, RemoteDataType.TimeTable, 'get_time_table');
    return true;
  }

  async getSignalData(wasmApi: WasmApi, signalIdList: SignalId[], logOutputChannel: LogFn): Promise<void> {
    const path = ['get_signals', ...signalIdList].join('/');
    await this.loadRemoteData(wasmApi, logOutputChannel, RemoteDataType.Signals, path);
  }

  close(): void {}
}

// #region WasmFormatHandler
export class WasmFormatHandler implements WaveformFileParser {
  private providerDelegate: VaporviewDocumentDelegate;
  private uri: vscode.Uri;
  private source: WaveformSource;
  private wasmWorker: Worker;
  private wasmModule: WebAssembly.Module;
  private wasmApi: WasmApi | undefined;
  private parametersLoaded: boolean = false;

  // Top level netlist items
  private netlistTop: NetlistItem[] = [];
  public netlistSearchable: boolean = false;

  public postMessageToWebview = (_message: Record<string, unknown>) => {};
  public metadata: WaveformDumpMetadata = {
    timeTableLoaded: false,
    scopeCount: 0,
    netlistIdCount: 0,
    signalIdCount: 0,
    timeTableCount: 0,
    timeEnd: 0,
    minTimeStep: 1,
    timeScale: 1,
    timeUnit: "ns",
  };

  constructor(
    providerDelegate: VaporviewDocumentDelegate,
    uri: vscode.Uri,
    source: WaveformSource,
    wasmWorker: Worker,
    wasmModule: WebAssembly.Module,
  ) {
    this.providerDelegate = providerDelegate;
    this.uri = uri;
    this.source = source;
    this.wasmWorker = wasmWorker;
    this.wasmModule = wasmModule;
  }

  static async create(
    providerDelegate: VaporviewDocumentDelegate,
    uri: vscode.Uri,
    source: WaveformSource,
    wasmWorkerFile: string,
    wasmModule: WebAssembly.Module,
  ): Promise<WasmFormatHandler> {
    const wasmWorker = new Worker(wasmWorkerFile);
    const handler = new WasmFormatHandler(providerDelegate, uri, source, wasmWorker, wasmModule);
    await handler.initWasmApi();
    return handler;
  }

  private async initWasmApi() {
    const { api, fail } = createWorkerClient(this.wasmWorker, this.service);
    this.wasmApi = api;
    this.wasmWorker.on('error', fail);
    this.wasmWorker.on('exit', (code: number) => fail(new Error(`Worker exited with code ${code}`)));
    await this.wasmApi.init(this.wasmModule);
  }

  // WASM service callbacks
  private readonly service: WasmService = {
    log: (msg: string) => { console.log(msg); },
    outputlog: (msg: string) => { this.providerDelegate.logOutputChannel(msg); },
    setmetadata: (scopecount: number, varcount: number, timescale: number, timeunit: string) => {
      this.metadata.scopeCount = scopecount;
      this.metadata.netlistIdCount = varcount;
      this.metadata.timeScale = timescale;
      this.metadata.timeUnit = timeunit;
    },
    setchunksize: (chunksize: bigint, timeend: bigint, timetablelength: bigint) => {
      this.metadata.timeEnd = Number(timeend);
      this.metadata.timeTableCount = Number(timetablelength);
      this.metadata.minTimeStep = Number(chunksize);
      this.metadata.timeTableLoaded = true;
    },
    sendtransitiondatachunk: (signalid: number, totalchunks: number, chunknum: number, min: number, max: number, transitionData: string) => {
      this.postMessageToWebview({
        command: 'update-waveform-chunk',
        signalId: signalid,
        transitionDataChunk: transitionData,
        totalChunks: totalchunks,
        chunkNum: chunknum,
        min: min,
        max: max
      } as ValueChangeDataChunk);
    },
    sendenumdata: (name: string, data: string) => {
      this.postMessageToWebview({
        command: 'update-enum-chunk',
        enumName: name,
        enumDataChunk: data,
      } as EnumDataChunk);
    },
    sendcompressedtransitiondata: (signalid: number, signalwidth: number, totalchunks: number, chunknum: number, min: number, max: number, compresseddata: Uint8Array, originalsize: number) => {
      this.postMessageToWebview({
        command: 'update-waveform-chunk-compressed',
        signalId: signalid,
        signalWidth: signalwidth,
        // Pass the Uint8Array as-is: webview.postMessage serializes typed arrays as
        // binary. Array.from() would turn each byte into a JSON number (~3-4x larger).
        compressedDataChunk: compresseddata,
        totalChunks: totalchunks,
        chunkNum: chunknum,
        min: min,
        max: max,
        originalSize: originalsize
      } as CompressedValueChangeDataChunk);
    }
  };

  async loadNetlist(): Promise<void> {
    await this.source.loadNetlist(this.wasmApi!, this.uri, this.providerDelegate.logOutputChannel);
    this.netlistTop = await this.getChildren(undefined);
    this.netlistSearchable = true;
  }

  async loadBody() {
    const loadParams = await this.source.loadBody(this.wasmApi!, this.uri, this.providerDelegate.logOutputChannel);
    if (loadParams) {
      this.loadTopLevelParameters();
    }
  }

  private getParametersInTreeData(treeData: NetlistItem[]): NetlistItem[] {
    const result: NetlistItem[] = [];
    treeData.forEach((item) => {
      if (item.type === 'Parameter') {
        result.push(item);
      }
      if (item.children.length > 0) {
        result.push(...this.getParametersInTreeData(item.children as NetlistItem[]));
      }
    });
    return result;
  }

  private async loadTopLevelParameters() {
    if (!this.wasmApi) { return; }
    if (this.parametersLoaded) { return; }

    const parameterItems = this.getParametersInTreeData(this.netlistTop);
    const signalIdList = parameterItems.map((param) => param.signalId);
    const params = await this.wasmApi!.getparametervalues(new Uint32Array(signalIdList));
    const parameterValues = JSON.parse(params);
    parameterItems.forEach((param) => {
      const paramValue = parameterValues.find((entry: [number, string]) => entry[0] === param.signalId);
      if (paramValue) {
        param.setParamAndTooltip(paramValue[1]);
      }
    });
    this.providerDelegate.updateViews(this.uri);
    this.parametersLoaded = true;
  }

  async getChildren(element: NetlistItem | undefined): Promise<NetlistItem[]> {
    if (!this.wasmApi) { return []; }
    if (element && element.children.length > 0) { return element.children; }
    if (!element && this.netlistTop.length > 0) { return this.netlistTop; }
    
    const topLevel   = element === undefined;
    const scopeId    = topLevel ? -1 : element.netlistId;
    const scopePath  = topLevel ? [] : element.scopePath.concat([element.name]); 
    const children   = await this.wasmApi!.getchildren(scopeId);
    const childItems = JSON.parse(children);
    const result     = [];

    const scopes: NetlistItem[] = childItems.scopes?.map((child: { name: string; type: string; id: number }) => {
      return createScope(child.name, child.type, scopePath, child.id, -1, this.uri);
    }) || [];
    const vars: NetlistItem[] = childItems.vars?.map((child: { name: string; paramValue: string; type: string; encoding: string; netlistId: number; signalId: number; width: number; msb: number; lsb: number; enumType: string }) => {
      return createVar(child.name, child.paramValue, child.type, child.encoding.split('(')[0], scopePath, child.netlistId, child.signalId, child.width, child.msb, child.lsb, child.enumType, false /*isFsdb*/, this.uri);
    }) || [];

    result.push(...scopes);
    result.push(...vars);

    return result;
  }

  async getSignalData(signalIdList: SignalId[]): Promise<void> {
    
    try {
      await this.source.getSignalData(this.wasmApi!, signalIdList, this.providerDelegate.logOutputChannel);
    } catch (error) {
      // Unblock the webview for the requested signals
      signalIdList.forEach(signalId => {
        this.service.sendtransitiondatachunk(signalId, 1, 0, 0, 1, '[]');
      });
      throw error;
    }
    this.loadTopLevelParameters();
  }

  async getEnumData(enumList: EnumQueueEntry[]): Promise<void> {
    const netlistIdList = enumList.map((entry) => entry.netlistId);
    this.wasmApi!.getenumdata(new Uint32Array(netlistIdList));
  }

  async getValuesAtTime(time: number, instancePaths: string[]): Promise<ValuesAtTimeResult[]> {
    if (!this.wasmApi) { return []; }
    try {
      const result = await this.wasmApi!.getvaluesattime(BigInt(time), instancePaths.join(" "));
      return JSON.parse(result);
    } catch (error) {
      this.providerDelegate.logOutputChannel("Failed to get values at time: " + error);
      return [];
    }
  }

  public async searchNetlist(searchString: string, scopeId: number): Promise<NetlistSearchResult> {
    const resultJson = await this.wasmApi!.searchnetlist(searchString, scopeId);
    try {
      return JSON.parse(resultJson) as NetlistSearchResult;
    } catch {
      return { totalResults: 0, searchResults: [] };
    }
  }

  async unload(): Promise<void> {
    Promise.resolve(this.source.close()).catch((error) => {
      this.providerDelegate.logOutputChannel("Failed to close " + this.uri.fsPath + ": " + error);
    });

    if (this.wasmApi) {
      await this.wasmApi.unload();
    }
    this.parametersLoaded = false;
    this.netlistTop = [];
  }

  dispose(): void {
    this.unload();
    this.wasmWorker.terminate();
  }
}
