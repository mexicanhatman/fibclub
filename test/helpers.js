// A minimal valid JPEG header: SOI, APP0-less, SOF0 with given dimensions, EOI
export function fakeJpeg(w = 128, h = 128, pad = 0) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.alloc(pad), Buffer.from([0xff, 0xd9])]);
}
export const fakeJpegUrl = (...a) => `data:image/jpeg;base64,${fakeJpeg(...a).toString('base64')}`;

