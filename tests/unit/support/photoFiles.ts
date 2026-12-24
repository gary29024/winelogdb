/**
 * Small photo files built block by block, the way a phone writes them. The
 * label stands where the compressed picture goes, and everything a friend must
 * not receive says SECRET or sits in the EXIF block below.
 */
const letters = (text: string) => [...text].map((letter) => letter.charCodeAt(0));
const two = (value: number) => [value >> 8, value & 255];
const four = (value: number) => [...two(value >>> 16), ...two(value & 0xffff)];
const backwards = (value: number) => four(value).reverse();
const file = (...parts: number[][]) => new Uint8Array(parts.flat());

/** Phone, date, direction and place (22°17'N 114°10'E), laid out as an iPhone does. */
function exif(turn: number) {
  const entry = (tag: number, type: number, count: number, value: number[]) => [
    ...two(tag),
    ...two(type),
    ...four(count),
    ...value,
  ];
  const degrees = (whole: number, minutes: number) => [whole, 1, minutes, 1, 0, 1].flatMap(four);
  return [
    ...letters('MM\0*'),
    ...four(8),
    ...two(4),
    ...entry(0x010f, 2, 6, four(62)),
    ...entry(0x0112, 3, 1, [...two(turn), 0, 0]),
    ...entry(0x0132, 2, 20, four(68)),
    ...entry(0x8825, 4, 1, four(88)),
    ...four(0),
    ...letters('Apple\0'),
    ...letters('2026:12:20 20:15:00\0'),
    ...two(4),
    ...entry(1, 2, 2, letters('N\0\0\0')),
    ...entry(2, 5, 3, four(142)),
    ...entry(3, 2, 2, letters('E\0\0\0')),
    ...entry(4, 5, 3, four(166)),
    ...four(0),
    ...degrees(22, 17),
    ...degrees(114, 10),
  ];
}

const jpegBlock = (mark: number, content: number[]) => [0xff, mark, ...two(content.length + 2), ...content];
const COLOURS = jpegBlock(0xe2, letters('ICC_PROFILE\0\x01\x01colours'));

/** One table, the size, and the compressed picture: here two runs, as in a photo that loads from blurred to sharp. */
const jpegPicture = (label: string) => [
  ...jpegBlock(0xdb, [0, 16, 11]),
  ...jpegBlock(0xc2, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]),
  ...jpegBlock(0xda, [1, 1, 0, 0, 0, 0]),
  ...letters(label),
  ...[0xff, 0x00, 0xff, 0xd0],
  ...letters('restarted'),
  ...jpegBlock(0xda, [1, 1, 0, 1, 63, 0]),
  ...letters('sharper'),
  ...[0xff, 0xd9],
];

export const plainJpeg = (label: string) => file([0xff, 0xd8], COLOURS, jpegPicture(label));

export const phoneJpeg = (label: string, turn = 1) =>
  file(
    [0xff, 0xd8],
    jpegBlock(0xe1, [...letters('Exif\0\0'), ...exif(turn)]),
    jpegBlock(0xe1, letters('http://ns.adobe.com/xap/1.0/\0SECRET place again')),
    COLOURS,
    jpegBlock(0xe2, letters('MPF\0SECRET list of pictures')),
    jpegBlock(0xfe, letters('SECRET comment')),
    jpegPicture(label),
    letters('SECRET film after the end'),
  );

const pngBlock = (name: string, content: number[]) => [
  ...four(content.length),
  ...letters(name),
  ...content,
  ...four(0),
];
const PNG_START = [0x89, ...letters('PNG\r\n\x1a\n')];

export const plainPng = (label: string) =>
  file(PNG_START, pngBlock('IHDR', [1]), pngBlock('iCCP', [2]), pngBlock('IDAT', letters(label)), pngBlock('IEND', []));

export const phonePng = (label: string, turn = 1) =>
  file(
    PNG_START,
    pngBlock('IHDR', [1]),
    pngBlock('eXIf', exif(turn)),
    pngBlock('iCCP', [2]),
    pngBlock('iTXt', letters('SECRET place')),
    pngBlock('tIME', letters('SECRET')),
    pngBlock('IDAT', letters(label)),
    pngBlock('zTXt', letters('SECRET comment')),
    pngBlock('IEND', []),
    letters('SECRET after the end'),
  );

const webpBlock = (name: string, content: number[]) => [
  ...letters(name),
  ...backwards(content.length),
  ...content,
  ...(content.length % 2 ? [0] : []),
];
const webp = (...blocks: number[][]) =>
  file(letters('RIFF'), backwards(blocks.flat().length + 4), letters('WEBP'), ...blocks);

/** The first byte of VP8X lists what else the file holds: colours 0x20, EXIF 0x08, XMP 0x04, animation 0x02. */
const contents = (flags: number) => webpBlock('VP8X', [flags, 0, 0, 0, 1, 0, 0, 1, 0, 0]);

export const plainWebp = (label: string) =>
  webp(contents(0x20), webpBlock('ICCP', [1, 2, 3]), webpBlock('VP8 ', letters(label)));

export const phoneWebp = (label: string, turn = 1) =>
  webp(
    contents(0x20 | 0x08 | 0x04),
    webpBlock('ICCP', [1, 2, 3]),
    webpBlock('VP8 ', letters(label)),
    webpBlock('EXIF', exif(turn)),
    webpBlock('XMP ', letters('SECRET place again')),
    webpBlock('NOTE', letters('SECRET')),
  );

export const animatedWebp = () => webp(contents(0x02), webpBlock('ANIM', [0]), webpBlock('ANMF', letters('SECRET')));

/** The start of an iPhone's HEIC file, with its place. */
export const heic = () => file(four(24), letters('ftypheic'), four(0), letters('SECRET'), exif(6));

/** The bytes as text, to look for words in. */
export const words = (photo: Uint8Array | ArrayBuffer) => String.fromCharCode(...new Uint8Array(photo));
