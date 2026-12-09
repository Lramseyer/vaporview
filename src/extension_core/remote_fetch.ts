// Time limit for one request to a remote surfer server, including reading the body.
export const REMOTE_REQUEST_TIMEOUT_MS = 120_000;

// Fetches a URL and returns the whole body. A server that accepts the connection but
// never answers would otherwise leave the caller (and its progress notification) waiting forever.
export async function fetchRemoteBytes(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number = REMOTE_REQUEST_TIMEOUT_MS,
): Promise<Uint8Array> {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for the remote server`, { cause: error });
    }
    throw error;
  }
}
