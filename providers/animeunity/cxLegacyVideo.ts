import { decompress } from "fzstd";
import { videoOwnersZstd } from "./cxLegacyVideoIndex";

let owners: Uint8Array | undefined;

export function legacyCxVideoTitle(videoId: number): number | undefined {
  if (!Number.isSafeInteger(videoId) || videoId <= 0) return;
  owners ??= decompress(Uint8Array.from(atob(videoOwnersZstd), char => char.charCodeAt(0)));
  const offset = videoId * 2;
  if (offset >= owners.length) return;
  return (owners[offset] | (owners[offset + 1] << 8)) || undefined;
}
