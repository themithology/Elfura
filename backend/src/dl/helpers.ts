import { isIP } from 'node:net';
import type { DlCandidate, DlMetadata, DlQuery } from './types.js';

export function normalizeTitle(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

export function hasExactIdentity(title: string, year: string | undefined, query: DlQuery, metadata: DlMetadata): boolean {
  const wanted = new Set([metadata.title, metadata.originalTitle].filter((v): v is string => Boolean(v)).map(normalizeTitle));
  if (!wanted.has(normalizeTitle(title))) return false;
  const wantedYear = metadata.year.match(/\b(?:19|20)\d{2}\b/)?.[0];
  if (wantedYear && year !== wantedYear) return false;
  return query.type === 'movie' || query.type === 'tv';
}

export function safePublicHttpsUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname || isIP(url.hostname)) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return null;
    if (/^(?:0|10|127|169\.254|192\.168)\./.test(host) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return null;
    return url;
  } catch {
    return null;
  }
}

export function isMkvFilename(value: string): boolean {
  return /\.mkv$/i.test(value.trim().split(/[?#]/, 1)[0]);
}

export function formatSize(raw: unknown): string {
  const bytes = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.replace(/[, ]/g, '')) : NaN;
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${size.toFixed(index >= 3 ? 2 : 1)} ${units[index]}`;
}

export function qualityFromName(name: string): string {
  return name.match(/(?:2160|1440|1080|720|576|480|360)p/i)?.[0]?.toLowerCase() ?? '';
}

export function languageFromName(name: string): string {
  const normalized = name.toLowerCase();
  const found = ['hindi', 'tamil', 'telugu', 'malayalam', 'kannada', 'bengali', 'english', 'japanese', 'korean']
    .filter((language) => new RegExp(`(?:^|[^a-z])${language}(?:[^a-z]|$)`, 'i').test(normalized));
  return found.length ? [...new Set(found)].map((v) => v[0].toUpperCase() + v.slice(1)).join(' + ') : '';
}

export function normalizeCandidate(candidate: DlCandidate): DlCandidate | null {
  const name = candidate.name.trim().slice(0, 240);
  const url = safePublicHttpsUrl(candidate.downloadUrl);
  if (!name || !isMkvFilename(name) || !url) return null;
  return { ...candidate, name, downloadUrl: url.toString(), quality: candidate.quality.slice(0, 24), size: candidate.size.slice(0, 40), language: candidate.language.slice(0, 100), source: candidate.source.slice(0, 80) };
}

export function dedupeCandidates(candidates: DlCandidate[], max: number): DlCandidate[] {
  const seen = new Set<string>();
  return candidates.map(normalizeCandidate).filter((candidate): candidate is DlCandidate => {
    if (!candidate) return false;
    const url = new URL(candidate.downloadUrl);
    const key = `${url.hostname}${url.pathname}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => Number.parseInt(b.quality, 10) - Number.parseInt(a.quality, 10)).slice(0, max);
}
