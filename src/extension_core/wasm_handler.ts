import * as vscode from 'vscode';
import { promisify } from 'util';
import { Worker } from 'worker_threads';
import * as fs from 'fs';

import type { EnumQueueEntry, SignalId, ValueChangeDataChunk, CompressedValueChangeDataChunk, EnumDataChunk, WaveformDumpMetadata } from '../common/types';
import type { VaporviewDocumentDelegate } from './viewer_provider';
import { createWorkerClient, type WasmApi, type WasmService } from './wasm_rpc';
import { type NetlistItem, createScope, createVar } from './tree_view';
import type { WaveformFileParser, NetlistSearchResult } from './document';
import type { ValuesAtTimeResult } from '../../packages/vaporview-api/types';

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

// #region WasmFormatHandler
export class WasmFormatHandler implements WaveformFileParser {
  private providerDelegate: VaporviewDocumentDelegate;
  private uri: vscode.Uri;
  private fileType: string;
  private fileReader: fsWrapper;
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
    fileType: string,
    fileReader: fsWrapper,
    wasmWorker: Worker,
    wasmModule: WebAssembly.Module,
  ) {
    this.providerDelegate = providerDelegate;
    this.uri = uri;
    this.fileType = fileType;
    this.fileReader = fileReader;
    this.wasmWorker = wasmWorker;
    this.wasmModule = wasmModule;
  }

  static async create(
    providerDelegate: VaporviewDocumentDelegate,
    uri: vscode.Uri,
    fileType: string,
    wasmWorkerFile: string,
    wasmModule: WebAssembly.Module,
  ): Promise<WasmFormatHandler> {
    const fsWrapper = await getFsWrapper(uri);
    const wasmWorker = new Worker(wasmWorkerFile);
    const handler = new WasmFormatHandler(providerDelegate, uri, fileType, fsWrapper, wasmWorker, wasmModule);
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
        compressedDataChunk: Array.from(compresseddata),
        totalChunks: totalchunks,
        chunkNum: chunknum,
        min: min,
        max: max,
        originalSize: originalsize
      } as CompressedValueChangeDataChunk);
    }
  };

  async loadNetlist(): Promise<void> {
    this.providerDelegate.logOutputChannel("Using " + this.fileReader.type + " - Loading " + this.fileType + " file: " + this.uri.fsPath);
    await this.fileReader.loadFile(this.uri, this.fileType);

    if (this.fileReader.type === 'nodeFs') {
      await this.wasmApi!.setupFile(this.fileReader.fd);
    } else {
      // Workspace / virtual-FS path.
      // Transfer ownership of the ArrayBuffer to the worker — zero extra copies.
      const buf = this.fileReader.fileData!.buffer as ArrayBuffer;
      await this.wasmApi!.setupFile(0, buf);
    }

    if (this.fileType === 'fst' && this.fileReader.loadStatic === false) {
      const fstMaxStaticLoadSize = vscode.workspace.getConfiguration('vaporview').get('fstMaxStaticLoadSize');
      this.providerDelegate.logOutputChannel(
        this.uri.fsPath + ' is larger than the max static load size of ' + fstMaxStaticLoadSize +
        ' MB. File will be loaded dynamically. Configure max load size in the settings menu');
    }

    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "Parsing Netlist for " + this.uri.fsPath,
      cancellable: false
    }, async () => {
      await this.wasmApi!.loadfile(BigInt(this.fileReader.fileSize), this.fileReader.fd, this.fileReader.loadStatic, this.fileReader.bufferSize);
    });

    this.netlistTop = await this.getChildren(undefined);
    this.netlistSearchable = true;
  }

  async loadBody() {
    if (this.fileType === 'vcd') {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Parsing Waveforms for " + this.uri.fsPath,
        cancellable: false
      }, async () => {
        await this.wasmApi!.readbody();
      });
    } else {
      await this.wasmApi!.readbody();
    }

    if (this.fileType !== 'fst') {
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
    this.wasmApi!.getsignaldata(new Uint32Array(signalIdList));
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
      this.providerDelegate.logOutputChannel("Failed to get values at time from remote server: " + error);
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
    const fd = this.fileReader.fd;
    if (fd !== 0) {
      this.fileReader.fd = 0;
      Promise.resolve(this.fileReader.close(fd)).catch((error) => {
        this.providerDelegate.logOutputChannel("Failed to close " + this.uri.fsPath + ": " + error);
      });
    }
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
