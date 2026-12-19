/** Decode a data-URL / base64 JPEG and sanity check it without an image library. */
export const MAX_AVATAR_BYTES = 40 * 1024;
export const MAX_AVATAR_DIM = 256;

export function parseJpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / start of scan: no size header came first
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return null; // malformed segment length
    i += 2 + len;
  }
  return null;
}

/** @returns {Buffer|null} the JPEG bytes, or null when invalid */
export function decodeAvatar(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return null;
  if (m[1].length > MAX_AVATAR_BYTES * 1.4) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length === 0 || buf.length > MAX_AVATAR_BYTES) return null;
  const size = parseJpegSize(buf);
  if (!size || size.width > MAX_AVATAR_DIM || size.height > MAX_AVATAR_DIM || size.width < 1 || size.height < 1) return null;
  return buf;
}
