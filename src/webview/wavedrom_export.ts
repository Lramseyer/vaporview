// One signal entry in the WaveDrom document that "Copy Selection as WaveDrom"
// puts on the clipboard.
export interface WaveDromEntry {
  name: string;
  wave: string;
  data?: string[];
}

// Build that document. WaveDrom reads it with JSON.parse, and RFC 8259
// section 5 only allows a comma between elements, so the last signal must not
// be followed by one.
export function buildWaveDromExport(signals: WaveDromEntry[]): string {
  if (signals.length === 0) {return '{"signal": []}';}
  const entries = signals.map((signal) => `  ${JSON.stringify(signal)}`).join(',\n');
  return `{"signal": [\n${entries}\n]}`;
}
