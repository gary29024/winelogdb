import { gps, orientation, parse } from 'exifr';
import { describe, expect, it } from 'vitest';
import { withoutHiddenDetails } from '../../src/lib/images/hiddenDetails';
import {
  animatedWebp,
  heic,
  phoneJpeg,
  phonePng,
  phoneWebp,
  plainJpeg,
  plainPng,
  plainWebp,
  words,
} from './support/photoFiles';

describe('taking the hidden details out of a photo for a friend', () => {
  it.each([
    ['JPEG', phoneJpeg('the picture'), plainJpeg('the picture'), 'image/jpeg'],
    ['PNG', phonePng('the picture'), plainPng('the picture'), 'image/png'],
    ['WebP', phoneWebp('the picture'), plainWebp('the picture'), 'image/webp'],
  ])('keeps the picture and colours of a %s and nothing else', (_format, fromPhone, pictureOnly, type) => {
    expect(words(fromPhone)).toMatch(/SECRET/);
    expect(withoutHiddenDetails(fromPhone)).toEqual({ bytes: pictureOnly, type });
    // A photo with nothing to hide is passed on byte for byte.
    expect(withoutHiddenDetails(pictureOnly)).toEqual({ bytes: pictureOnly, type });
  });

  it('removes a place, date and phone that a photo reader finds in the original', async () => {
    const original = phoneJpeg('the picture', 6);
    expect(await gps(original)).toEqual({ latitude: 22 + 17 / 60, longitude: 114 + 10 / 60 });
    expect(await parse(original)).toMatchObject({ Make: 'Apple', ModifyDate: expect.any(Date) });

    const clean = withoutHiddenDetails(original)!.bytes;
    expect(await gps(clean)).toBeUndefined();
    expect(words(clean)).not.toMatch(/SECRET|Apple|2026/);
    expect(words(clean)).toContain('the picture');
  });

  it.each([3, 5, 6, 8])('still says which way up a turned photo goes (%i)', async (turn) => {
    const clean = withoutHiddenDetails(phoneJpeg('sideways', turn))!.bytes;
    expect(await orientation(clean)).toBe(turn);
    expect(await parse(clean, { translateValues: false })).toEqual({ Orientation: turn });
  });

  it('refuses what it cannot clean, so that it is never passed on as it is', () => {
    const jpeg = phoneJpeg('the picture');
    const refused = [
      heic(),
      animatedWebp(),
      phonePng('turned', 6),
      phoneWebp('turned', 6),
      jpeg.slice(0, 60),
      new Uint8Array([...jpeg.slice(0, 2), 0, ...jpeg.slice(2)]),
      phonePng('cut short').slice(0, 60),
      phoneWebp('cut short').slice(0, 60),
      new TextEncoder().encode('<html>not a photo</html>'),
      new Uint8Array(),
    ];
    for (const photo of refused) expect(withoutHiddenDetails(photo)).toBeNull();
  });
});
