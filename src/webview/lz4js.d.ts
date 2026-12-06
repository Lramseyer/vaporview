declare module 'lz4js' {
  export function decompress(input: Uint8Array, maxSize?: number): Uint8Array;
  export function compress(input: Uint8Array, maxSize?: number): Uint8Array;
}
