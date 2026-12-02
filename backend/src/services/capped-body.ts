/**
 * Read a response body as text, or say why it is over `maxBytes`. A declared
 * Content-Length over the bound is refused without reading a byte; a body
 * without one is read as a stream and abandoned the moment it passes the bound.
 * The two reasons differ so the log says which guard fired.
 */
export async function readResponseTextCapped(
  res: Response,
  maxBytes: number,
): Promise<{ text: string } | { tooBig: string }> {
  const declaredHeader = res.headers.get("content-length");
  const declared = declaredHeader === null ? Number.NaN : Number(declaredHeader);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    return { tooBig: `declares ${declared} bytes` };
  }
  if (!res.body) return { text: "" };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { tooBig: `streams more than ${maxBytes} bytes` };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes) };
}
