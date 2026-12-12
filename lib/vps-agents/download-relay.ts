import "server-only";

type IncomingFile = { body: ReadableStream<Uint8Array>; size: number };
type Download = IncomingFile | { error: string };

// The browser and worker requests meet in the same DevBrain app process. File bytes flow with backpressure.
const app = globalThis as typeof globalThis & {
  devbrainDownloads?: Map<string, (download: Download) => void>;
};
const waiting = app.devbrainDownloads ??= new Map();

export function waitForDownload(id: string, signal: AbortSignal) {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(75_000);
  const stop = AbortSignal.any([timeout, signal, controller.signal]);
  const response = new Promise<Download>((resolve) => {
    const cancel = () => finish({ error: "O executor não iniciou o download. Tente novamente." });
    function finish(result: Download) {
      stop.removeEventListener("abort", cancel);
      waiting.delete(id);
      resolve(result);
    }
    if (stop.aborted) cancel();
    else {
      waiting.set(id, finish);
      stop.addEventListener("abort", cancel, { once: true });
    }
  });
  return { response, cancel: () => controller.abort() };
}

export function failDownload(id: string, error: string) {
  waiting.get(id)?.({ error });
}

export async function relayDownload(id: string, source: ReadableStream<Uint8Array> | null, size: number, signal: AbortSignal) {
  const receive = waiting.get(id);
  if (!receive || (!source && size !== 0)) return false;
  const input = source ?? new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  let received = 0;
  const transfer = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > size) throw new Error("Download excedeu o tamanho anunciado.");
      controller.enqueue(chunk);
    },
    flush() {
      if (received !== size) throw new Error("Download incompleto.");
    },
  });
  receive({ body: transfer.readable, size });
  return input.pipeTo(transfer.writable, { signal }).then(() => true, () => false);
}
