import { Hash } from "fast-sha256";
import { Decompress } from "fzstd";
import { ProviderContext } from "../types";

export const yieldToUi = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

export async function checksum(context: ProviderContext, bytes: Uint8Array) {
  if (context.Crypto?.digest) return hex(new Uint8Array(await context.Crypto.digest("SHA-256", bytes)));
  const hash = new Hash();
  const size = 64 * 1024;
  for (let start = 0; start < bytes.length; start += size) {
    hash.update(bytes.subarray(start, start + size));
    if (start && (start / size) % 8 === 0) await yieldToUi();
  }
  return hex(hash.digest());
}

export async function decompressCatalog(bytes: Uint8Array, size: number) {
  const raw = new Uint8Array(size);
  let written = 0;
  const decoder = new Decompress(chunk => {
    if (written + chunk.length > size) throw new Error("StreamingUnity catalog exceeds declared size");
    raw.set(chunk, written);
    written += chunk.length;
  });
  const stride = 16 * 1024;
  for (let start = 0; start < bytes.length; start += stride) {
    const end = Math.min(start + stride, bytes.length);
    decoder.push(bytes.subarray(start, end), end === bytes.length);
    if (start && (start / stride) % 4 === 0) await yieldToUi();
  }
  if (written !== size) throw new Error("Invalid decompressed StreamingUnity catalog size");
  return raw;
}

/** Decode batches of UTF-16 code units without per-character string allocation. */
export async function decodeCatalogUtf8(bytes: Uint8Array) {
  const parts: string[] = [];
  const units = new Uint16Array(8192);
  let input = 0;
  while (input < bytes.length) {
    let count = 0;
    while (input < bytes.length && count < units.length - 1) {
      const lead = bytes[input++];
      if (lead < 128) {
        units[count++] = lead;
        continue;
      }
      const length = lead < 224 ? 2 : lead < 240 ? 3 : 4;
      if (lead < 194 || lead > 244 || input + length - 1 > bytes.length) {
        throw new Error("Invalid UTF-8 in StreamingUnity catalog");
      }
      let point = lead & (127 >> length);
      for (let offset = 1; offset < length; offset++) {
        const next = bytes[input++];
        if ((next & 192) !== 128) throw new Error("Invalid UTF-8 in StreamingUnity catalog");
        point = (point << 6) | (next & 63);
      }
      if (point < (length === 2 ? 128 : length === 3 ? 2048 : 65536) ||
          point > 1114111 || (point >= 55296 && point <= 57343)) {
        throw new Error("Invalid UTF-8 in StreamingUnity catalog");
      }
      if (point > 65535) {
        point -= 65536;
        units[count++] = 55296 | (point >> 10);
        units[count++] = 56320 | (point & 1023);
      } else {
        units[count++] = point;
      }
    }
    parts.push(String.fromCharCode.apply(null, units.subarray(0, count) as unknown as number[]));
    if (parts.length % 16 === 0) await yieldToUi();
  }
  return parts.join("");
}
