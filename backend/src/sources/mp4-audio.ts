import { normalizeLang } from './lang.js';

interface Box { type: string; start: number; end: number; data: number }
export interface Mp4AudioEvidence { trackCount: number; languages: string[] }
type AudioMetadata = Mp4AudioEvidence;

function boxes(buf: Buffer, from: number, to: number): Box[] | null {
  const result: Box[] = [];
  for (let pos = from; pos < to;) {
    if (to - pos < 8) return null;
    let size = buf.readUInt32BE(pos), header = 8;
    if (size === 1) {
      if (to - pos < 16) return null;
      const big = buf.readBigUInt64BE(pos + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(big); header = 16;
    } else if (size === 0) size = to - pos;
    if (size < header || pos + size > to) return null;
    result.push({ type: buf.toString('ascii', pos + 4, pos + 8), start: pos, end: pos + size, data: pos + header });
    pos += size;
  }
  return result;
}

function languageAt(buf: Buffer, data: number, end: number, version: number): string | null {
  if (version !== 0 && version !== 1) return null;
  const offset = data + (version === 1 ? 32 : 20);
  if (offset + 2 > end) return null;
  const packed = buf.readUInt16BE(offset);
  const codes = [(packed >> 10) & 31, (packed >> 5) & 31, packed & 31];
  if (!codes.every(value => value >= 1 && value <= 26)) return null;
  const normalized = normalizeLang(String.fromCharCode(...codes.map(value => value + 96)));
  return normalized.code === 'und' ? null : normalized.code;
}

function audioMetadata(buf: Buffer, moov: Box): AudioMetadata | null {
  const children = boxes(buf, moov.data, moov.end);
  if (!children) return null;
  let trackCount = 0;
  let taggedTrackCount = 0;
  const languages = new Set<string>();
  for (const trak of children.filter(box => box.type === 'trak')) {
    const track = boxes(buf, trak.data, trak.end);
    if (!track) return null;
    const mdia = track.find(box => box.type === 'mdia');
    if (!mdia) continue;
    const media = boxes(buf, mdia.data, mdia.end);
    if (!media) return null;
    const handler = media.find(box => box.type === 'hdlr');
    if (!handler || handler.data + 12 > handler.end || buf.toString('ascii', handler.data + 8, handler.data + 12) !== 'soun') continue;

    trackCount++;
    const mdhd = media.find(box => box.type === 'mdhd');
    if (!mdhd || mdhd.data >= mdhd.end) continue;
    const language = languageAt(buf, mdhd.data, mdhd.end, buf[mdhd.data]);
    if (!language) continue;
    taggedTrackCount++;
    languages.add(language);
  }

  // A partial language set is not enough to classify the stream: an untagged
  // second audio track could be a different dub. Publish only complete evidence.
  return {
    trackCount,
    languages: trackCount > 0 && taggedTrackCount === trackCount ? [...languages] : [],
  };
}

function findMoov(buf: Buffer, tail: boolean): Box | undefined {
  if (!tail) {
    // The range can end inside a later mdat; locate moov without requiring the
    // entire file to be present, while still validating every preceding box.
    for (let pos = 0; pos + 8 <= buf.length;) {
      const size = buf.readUInt32BE(pos);
      if (size < 8 || pos + size > buf.length) break;
      if (buf.toString('ascii', pos + 4, pos + 8) === 'moov') {
        return { type: 'moov', start: pos, data: pos + 8, end: pos + size };
      }
      pos += size;
    }
  } else {
    // A tail range may begin inside mdat. Check each complete moov-sized box,
    // then validate its full child hierarchy before trusting any language.
    for (let i = 4; i + 4 <= buf.length; i++) {
      if (buf.toString('ascii', i, i + 4) !== 'moov') continue;
      const start = i - 4, size = buf.readUInt32BE(start);
      if (size >= 8 && start + size === buf.length) {
        return { type: 'moov', start, data: start + 8, end: start + size };
      }
    }
  }
  return undefined;
}

/**
 * Languages from every audio track in a complete moov. A multi-track MP4 is
 * useful evidence too: unlike the old single-track-only probe, every explicitly
 * tagged track can now contribute a language. If even one track is untagged,
 * return no language set rather than implying that the known tracks are all of it.
 */
export function extractMp4AudioEvidence(buf: Buffer, tail = false): Mp4AudioEvidence {
  const moov = findMoov(buf, tail);
  if (!moov) return { trackCount: 0, languages: [] };
  return audioMetadata(buf, moov) ?? { trackCount: 0, languages: [] };
}

export function extractMp4AudioLanguages(buf: Buffer, tail = false): string[] {
  return extractMp4AudioEvidence(buf, tail).languages;
}

/** Only one audio track with an explicit mdhd language is single-language proof. */
export function extractMp4SingleAudioLanguage(buf: Buffer, tail = false): string | null {
  const evidence = extractMp4AudioEvidence(buf, tail);
  return evidence.trackCount === 1 && evidence.languages.length === 1 ? evidence.languages[0] : null;
}

/** Walk box headers without downloading large sample tables. `fetchWindow`
 * returns the bytes at the exact absolute offset; all reads and counts are bounded. */
async function extractMp4AudioMetadataByRanges(
  head: Buffer,
  total: number,
  fetchWindow: (offset: number, length: number) => Promise<Buffer | null>,
): Promise<AudioMetadata | null> {
  if (!Number.isSafeInteger(total) || total < head.length || total < 8) return null;
  const windows: { start: number; data: Buffer }[] = [{ start: 0, data: head }];
  let requests = 0, count = 0;
  const read = async (at: number, length: number): Promise<Buffer | null> => {
    if (at < 0 || at + length > total) return null;
    let win = windows.find(w => at >= w.start && at + length <= w.start + w.data.length);
    if (!win) {
      if (++requests > 8) return null;
      const data = await fetchWindow(at, Math.min(16 * 1024, total - at));
      if (!data || data.length < length) return null;
      win = { start: at, data };
      windows.push(win);
    }
    return win.data.subarray(at - win.start, at - win.start + length);
  };
  const list = async (start: number, end: number): Promise<Box[] | null> => {
    const found: Box[] = [];
    for (let at = start; at < end;) {
      if (++count > 128 || at + 8 > end) return null;
      const header = await read(at, 16 > end - at ? 8 : 16);
      if (!header) return null;
      let size = header.readUInt32BE(0), headerSize = 8;
      if (size === 1) {
        if (header.length < 16) return null;
        const big = header.readBigUInt64BE(8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        size = Number(big); headerSize = 16;
      } else if (size === 0) size = end - at;
      if (size < headerSize || at + size > end) return null;
      found.push({ type: header.toString('ascii', 4, 8), start: at, data: at + headerSize, end: at + size });
      at += size;
    }
    return found;
  };

  const top = await list(0, total);
  if (!top) return null;
  const moov = top.find(box => box.type === 'moov');
  if (!moov) return null;
  const children = await list(moov.data, moov.end);
  if (!children) return null;
  let trackCount = 0;
  let taggedTrackCount = 0;
  const languages = new Set<string>();

  for (const trak of children.filter(box => box.type === 'trak')) {
    const track = await list(trak.data, trak.end);
    if (!track) return null;
    const mdia = track.find(box => box.type === 'mdia');
    if (!mdia) continue;
    const media = await list(mdia.data, mdia.end);
    if (!media) return null;
    const handler = media.find(box => box.type === 'hdlr');
    if (!handler) continue;
    const handlerBytes = await read(handler.data, 12);
    if (!handlerBytes || handlerBytes.toString('ascii', 8, 12) !== 'soun') continue;

    trackCount++;
    const mdhd = media.find(box => box.type === 'mdhd');
    if (!mdhd) continue;
    const versionBytes = await read(mdhd.data, 1);
    if (!versionBytes) continue;
    const version = versionBytes[0];
    if (version !== 0 && version !== 1) continue;
    const languageOffset = mdhd.data + (version === 1 ? 32 : 20);
    if (languageOffset + 2 > mdhd.end) continue;
    const languageBytes = await read(languageOffset, 2);
    if (!languageBytes) continue;
    const packed = languageBytes.readUInt16BE(0);
    const chars = [(packed >> 10) & 31, (packed >> 5) & 31, packed & 31];
    if (!chars.every(value => value >= 1 && value <= 26)) continue;
    const normalized = normalizeLang(String.fromCharCode(...chars.map(value => value + 96)));
    if (normalized.code === 'und') continue;
    taggedTrackCount++;
    languages.add(normalized.code);
  }

  return {
    trackCount,
    languages: trackCount > 0 && taggedTrackCount === trackCount ? [...languages] : [],
  };
}

/** Language set from every MP4 audio track using bounded range reads. */
export async function extractMp4AudioEvidenceByRanges(
  head: Buffer,
  total: number,
  fetchWindow: (offset: number, length: number) => Promise<Buffer | null>,
): Promise<Mp4AudioEvidence> {
  return await extractMp4AudioMetadataByRanges(head, total, fetchWindow) ?? { trackCount: 0, languages: [] };
}

export async function extractMp4AudioLanguagesByRanges(
  head: Buffer,
  total: number,
  fetchWindow: (offset: number, length: number) => Promise<Buffer | null>,
): Promise<string[]> {
  return (await extractMp4AudioEvidenceByRanges(head, total, fetchWindow)).languages;
}

/** Bounded range-reader compatibility helper; only a single audio track is proof. */
export async function extractMp4AudioByRanges(
  head: Buffer,
  total: number,
  fetchWindow: (offset: number, length: number) => Promise<Buffer | null>,
): Promise<string | null> {
  const metadata = await extractMp4AudioMetadataByRanges(head, total, fetchWindow);
  return metadata?.trackCount === 1 && metadata.languages.length === 1 ? metadata.languages[0] : null;
}
