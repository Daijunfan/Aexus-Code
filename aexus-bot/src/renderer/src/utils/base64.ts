/** Chunked Uint8Array -> base64 encoder safe for large binary slices (avoids spread call-stack overflow). */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += 16384) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)))
  }
  return btoa(parts.join(''))
}
