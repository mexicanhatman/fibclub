// Small shared helpers: API calls, photo resizing, formatting.

export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let json = {};
  try { json = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw Object.assign(new Error(json.message || 'Something went wrong. Try again?'), { status: res.status, code: json.error });
  return json;
}

/** Centre-crop to a square, resize to 128x128, JPEG at 85% (keeps storage and bandwidth tiny). */
export async function resizeToAvatar(file, size = 128, quality = 0.85) {
  const bmp = await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That does not look like a picture.')); };
    img.src = url;
  });
  const w = bmp.naturalWidth || bmp.width;
  const h = bmp.naturalHeight || bmp.height;
  const side = Math.min(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const c = canvas.getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(0, 0, size, size);
  c.drawImage(bmp, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
  return canvas.toDataURL('image/jpeg', quality);
}

export const mmss = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const FACES = ['😎', '🤠', '🥸', '🤓', '😏', '🧐', '🤡', '👻', '🐙', '🦊', '🐸', '🦄', '🐢', '🦆', '🐧', '🦉'];
const COLORS = ['#ffd23f', '#4fe3b0', '#ff9ed1', '#a5c4ff', '#ffb27a', '#c9a8ff'];
export function faceFor(id = '') {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return { face: FACES[h % FACES.length], color: COLORS[(h >> 4) % COLORS.length] };
}

export const teamName = (t) => (t === 'red' ? 'Red' : 'Blue');
