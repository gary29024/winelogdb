/**
 * Takes the hidden details out of a photo before a friend receives it.
 *
 * A phone writes more into a photo than the picture: where and when it was
 * taken, with which phone, and sometimes a second picture or a short film after
 * the end. The owner's own file keeps all of that. A friend gets the same
 * picture, at the same size and quality, with only what is needed to show it
 * properly: its colours and which way up it goes.
 *
 * The file is taken apart and put together again without its extras, so the
 * picture itself is never compressed a second time. Only parts known to belong
 * to the picture are kept, so a kind of detail nobody thought of here is left
 * out rather than let through.
 */

export type CleanPhoto = { bytes: Uint8Array<ArrayBuffer>; type: 'image/jpeg' | 'image/png' | 'image/webp' };

/**
 * Null for a file this cannot clean, which must then not be passed on as it is:
 * another format (an iPhone's HEIC), a damaged file, and a PNG or WebP that has
 * to be turned before it is shown, which is too rare to rewrite here.
 */
export function withoutHiddenDetails(photo: Uint8Array): CleanPhoto | null {
  const as = (type: CleanPhoto['type'], parts: Uint8Array[] | null) => parts && { type, bytes: join(parts) };
  if (photo[0] === 0xff && photo[1] === 0xd8) return as('image/jpeg', jpegParts(photo));
  if (text(photo, 1, 3) === 'PNG') return as('image/png', pngParts(photo));
  if (text(photo, 0, 4) === 'RIFF' && text(photo, 8, 4) === 'WEBP') return as('image/webp', webpParts(photo));
  return null;
}

/**
 * A JPEG is a row of labelled blocks, then the compressed picture, then an end
 * mark. Phones put their second picture or film after that mark, where nothing
 * is needed to show the photo, so the copy stops there.
 */
function jpegParts(photo: Uint8Array): Uint8Array[] | null {
  const parts = [photo.subarray(0, 2)];
  let at = 2;
  let hasPicture = false;
  let turnKept = false;
  while (at < photo.length) {
    if (photo[at] !== 0xff) return null;
    while (photo[at + 1] === 0xff) at += 1; // a block may be padded in front
    const mark = photo[at + 1];
    if (mark === 0xd9) {
      parts.push(photo.subarray(at, at + 2));
      break;
    }
    const end = at + 2 + ((photo[at + 2] << 8) | photo[at + 3]);
    if (!(end >= at + 4) || end > photo.length) return null;
    const content = photo.subarray(at + 4, end);
    let next = end;
    if (mark === 0xda) {
      next = endOfScan(photo, end);
      hasPicture = true;
    }
    if (isJpegPicture(mark) || isJpegColour(mark, content)) parts.push(photo.subarray(at, next));
    else if (mark >= 0xe0) {
      if (mark === 0xe1 && !turnKept && text(content, 0, 4) === 'Exif') {
        turnKept = true;
        if (turnOf(content) > 1) parts.push(turnBlock(turnOf(content)));
      }
    } else return null;
    at = next;
  }
  return hasPicture ? parts : null;
}

/** The size, the tables and the compressed picture: everything a JPEG is decoded from. */
const isJpegPicture = (mark: number) => (mark >= 0xc0 && mark <= 0xcf) || (mark >= 0xda && mark <= 0xdf);

/** Blocks that say how the colours are meant. A JFIF block longer than this carries a small second picture. */
const isJpegColour = (mark: number, content: Uint8Array) =>
  (mark === 0xe0 && content.length === 14 && text(content, 0, 5) === 'JFIF\0') ||
  (mark === 0xe2 && text(content, 0, 12) === 'ICC_PROFILE\0') ||
  (mark === 0xee && text(content, 0, 5) === 'Adobe');

/** Where one run of compressed picture stops: at the next mark that is not part of the run itself. */
function endOfScan(photo: Uint8Array, from: number) {
  for (let at = photo.indexOf(0xff, from); at !== -1; at = photo.indexOf(0xff, at + 2)) {
    const mark = photo[at + 1];
    if (mark !== 0 && !(mark >= 0xd0 && mark <= 0xd7)) return at;
  }
  return photo.length;
}

/** Which way up the photo goes, 1 (as it is) to 8, from the EXIF block a camera writes. */
function turnOf(exif: Uint8Array) {
  const tiff = text(exif, 0, 4) === 'Exif' ? exif.subarray(6) : exif;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const little = text(tiff, 0, 2) === 'II';
  try {
    const list = view.getUint32(4, little);
    for (let entry = 0; entry < view.getUint16(list, little); entry += 1) {
      const at = list + 2 + entry * 12;
      if (view.getUint16(at, little) !== 0x0112) continue;
      const turn = view.getUint16(at + 8, little);
      return turn >= 1 && turn <= 8 ? turn : 1;
    }
  } catch {
    // A damaged block says nothing about the direction.
  }
  return 1;
}

/** An EXIF block that holds the direction and nothing else. */
function turnBlock(turn: number) {
  const nameAndLength = [0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0];
  const listOfOne = [0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0];
  const direction = [0x12, 0x01, 3, 0, 1, 0, 0, 0, turn, 0, 0, 0];
  return new Uint8Array([...nameAndLength, ...listOfOne, ...direction, 0, 0, 0, 0]);
}

/** A PNG is a row of named blocks. These are the ones that make or colour the picture. */
const PNG_PICTURE = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'sBIT'];

function pngParts(photo: Uint8Array): Uint8Array[] | null {
  const view = new DataView(photo.buffer, photo.byteOffset, photo.byteLength);
  const parts = [photo.subarray(0, 8)];
  for (let at = 8; at + 12 <= photo.length;) {
    const end = at + 12 + view.getUint32(at);
    const name = text(photo, at + 4, 4);
    if (end > photo.length || (name === 'eXIf' && turnOf(photo.subarray(at + 8, end - 4)) > 1)) return null;
    if (PNG_PICTURE.includes(name)) parts.push(photo.subarray(at, end));
    if (name === 'IEND') return parts;
    at = end;
  }
  return null;
}

/** The same for WebP. The parts of an animation are not among them. */
const WEBP_PICTURE = ['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ICCP'];

function webpParts(photo: Uint8Array): Uint8Array[] | null {
  const view = new DataView(photo.buffer, photo.byteOffset, photo.byteLength);
  const end = 8 + view.getUint32(4, true);
  if (end > photo.length) return null;
  const parts = [photo.slice(0, 12)];
  for (let at = 12; at < end;) {
    if (at + 8 > end) return null;
    const size = view.getUint32(at + 4, true);
    const name = text(photo, at, 4);
    if (at + 8 + size > end || name === 'ANIM') return null;
    if (name === 'EXIF' && turnOf(photo.subarray(at + 8, at + 8 + size)) > 1) return null;
    const next = at + 8 + size + (size % 2);
    if (WEBP_PICTURE.includes(name)) parts.push(photo.slice(at, next));
    // This block lists what the file contains, so it must stop announcing the parts left out.
    if (name === 'VP8X') parts[parts.length - 1][8] &= ~(0x08 | 0x04);
    at = next;
  }
  const size = parts.reduce((total, part) => total + part.length, 0) - 8;
  new DataView(parts[0].buffer).setUint32(4, size, true);
  return parts;
}

const text = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));

function join(parts: Uint8Array[]) {
  const whole = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}
