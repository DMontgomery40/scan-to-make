/** Frame UTF-8 JSON lines without retaining an entire pass. The limit applies
 * to a single buffered record including any incomplete multibyte sequence.
 * Split on ASCII LF before decoding so a chunk boundary never corrupts text. */
export class WorkerLines {
  #chunks: Buffer[] = [];
  #size = 0;
  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer, onLine: (line: Buffer) => void): boolean {
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const part = chunk.subarray(start, lf < 0 ? chunk.length : lf);
      if (this.#size + part.length > this.maxBytes) return false;
      if (part.length) {
        this.#chunks.push(part);
        this.#size += part.length;
      }
      if (lf < 0) break;
      onLine(this.finish());
      start = lf + 1;
    }
    return true;
  }

  finish(): Buffer {
    const result = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks, this.#size);
    this.#chunks = [];
    this.#size = 0;
    return result;
  }
}
