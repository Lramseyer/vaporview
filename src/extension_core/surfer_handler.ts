import * as vscode from 'vscode';
import { Worker } from 'worker_threads';
import type { EnumQueueEntry, SignalId, ValueChangeDataChunk, CompressedValueChangeDataChunk, EnumDataChunk, WaveformDumpMetadata } from '../common/types';

import type { VaporviewDocumentDelegate } from './viewer_provider';
import { createWorkerClient, type WasmApi, type WasmService } from './wasm_rpc';
import { type NetlistItem, createScope, createVar } from './tree_view';
import type { WaveformFileParser, NetlistSearchResult } from './document';
import type { ValuesAtTimeResult } from '../../packages/vaporview-api/types';


export class SurferFormatHandler implements WaveformFileParser {
  private providerDelegate: VaporviewDocumentDelegate;
  private uri: vscode.Uri;
  private serverUrl: string;
  private bearerToken?: string;
  private wasmWorker: Worker;
  private wasmModule: WebAssembly.Module;
  private wasmApi: WasmApi | undefined;

  // Top level netlist items
  private netlistTop: NetlistItem[] = [];
  public netlistSearchable: boolean = false;
  private parametersLoaded: boolean = false;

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
    serverUrl: string,
    wasmWorker: Worker,
    wasmModule: WebAssembly.Module,
    bearerToken?: string,
  ) {
    this.providerDelegate = providerDelegate;
    this.uri = uri;
    this.serverUrl = serverUrl;
    this.wasmWorker = wasmWorker;
    this.wasmModule = wasmModule;
    this.bearerToken = bearerToken;
  }

  static async create(
    providerDelegate: VaporviewDocumentDelegate,
    uri: vscode.Uri,
    serverUrl: string,
    wasmWorkerFile: string,
    wasmModule: WebAssembly.Module,
    bearerToken?: string,
  ): Promise<SurferFormatHandler> {
    const wasmWorker = new Worker(wasmWorkerFile);
    const handler = new SurferFormatHandler(providerDelegate, uri, serverUrl, wasmWorker, wasmModule, bearerToken);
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
    this.providerDelegate.logOutputChannel("Connecting to remote server: " + this.serverUrl);

    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "Connecting to remote server " + this.serverUrl,
      cancellable: false
    }, async () => {
      try {
        await loadRemoteData(this.serverUrl, this.wasmApi!, RemoteDataType.Hierarchy, 'get_hierarchy', this.bearerToken);
      } catch (error) {
        this.providerDelegate.logOutputChannel("Failed to connect to remote server: " + error);
        throw error;
      }
    });

    this.netlistTop = await this.getChildren(undefined);
    this.netlistSearchable = true;
  }

  async loadBody(): Promise<void> {

    try {
      await loadRemoteData(this.serverUrl, this.wasmApi!, RemoteDataType.TimeTable, 'get_time_table', this.bearerToken);
    } catch (error) {
      this.providerDelegate.logOutputChannel("Failed to connect to remote server: " + error);
      throw error;
    }

    this.loadTopLevelParameters();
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
      const path = ['get_signals', ...signalIdList].join('/');
      await loadRemoteData(this.serverUrl, this.wasmApi!, RemoteDataType.Signals, path, this.bearerToken);
    } catch (error) {
      this.providerDelegate.logOutputChannel("Failed to get signal data from remote server: " + error);
      // Send empty signal data for failed signals
      signalIdList.forEach(signalId => {
        this.postMessageToWebview({
          command: 'update-waveform-chunk',
          signalId: signalId,
          transitionDataChunk: '[]',
          totalChunks: 1,
          chunkNum: 0,
          min: 0,
          max: 1
        });
      });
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
    if (this.wasmApi) {
      await this.wasmApi!.unload();
    }
    this.parametersLoaded = false;
    this.netlistTop = [];
  }

  dispose(): void {
    this.unload();
    this.wasmWorker.terminate();
  }
}

// Must match the data_type values in libsurfer.rs SurferRemote::loadremotedata
enum RemoteDataType {
  Hierarchy = 0,
  TimeTable = 1,
  Signals = 2,
  Status = 3, // get_status has no real use in the extension but is here for completeness
}

// Fetches a surfer server route and hands the whole response body to the WASM parser.
// Returns the remote filename for Status, and an empty string otherwise.
async function loadRemoteData(server: string, wasmApi: WasmApi, dataType: RemoteDataType, path: string, bearerToken?: string): Promise<string> {

  const headers: Record<string, string> = {};
  if (bearerToken) {
    headers['Authorization'] = `Bearer ${bearerToken}`;
  }
  const response = await fetch(`${server}/${path}`, { headers });
  if (!response.ok) {throw new Error(`HTTP error! status: ${response.status}`);}

  const data = new Uint8Array(await response.arrayBuffer());
  return wasmApi.loadremotedata(dataType, data);
}