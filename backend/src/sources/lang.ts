/**
 * Elfura Backend — Dynamic Runtime Language Canonicalization
 * ==========================================================
 * Uses Node's built-in `Intl.Locale` and `Intl.DisplayNames` APIs, supplemented
 * by source-specific aliases, to normalize ISO 639-1, ISO 639-2 (`hin`, `eng`,
 * `jpn`, `kan`, `tam`, `tel`), CLDR exonyms (`Bengali` -> `bn`), numbered
 * manifest labels (`1. English`), bracketed flags (`en.[CC]`), and regional
 * dub qualifiers (`Spanish (LatAm)` -> `es-419`, `Portuguese (BR)` -> `pt-br`).
 */

const displayNamesDialect = new Intl.DisplayNames(['en'], { type: 'language' });
const displayNamesStandard = new Intl.DisplayNames(['en'], {
  type: 'language',
  languageDisplay: 'standard',
});
const displayNamesExonym = new Intl.DisplayNames(['en-AU'], { type: 'language' });
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
const COMPACT_BRACKET_LANGUAGE_LIST = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?(?:\s*[+&]\s*[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?)+$/;

let reverseNameIndex: Map<string, string> | null = null;

const LANGUAGE_NAME_LOCALES = [
  'ar', 'bn', 'de', 'es', 'fa', 'fr', 'gu', 'hi', 'id', 'it', 'ja', 'kn',
  'ko', 'ml', 'mr', 'ms', 'ne', 'nl', 'pa', 'pl', 'pt', 'ru', 'si', 'ta',
  'te', 'th', 'tr', 'uk', 'ur', 'vi', 'zh',
];

function lookupCodeByLanguageName(nameLower: string): string | undefined {
  if (!reverseNameIndex) {
    reverseNameIndex = new Map<string, string>();
    const providers = [displayNamesDialect, displayNamesStandard, displayNamesExonym];
    for (const locale of LANGUAGE_NAME_LOCALES) {
      try {
        providers.push(new Intl.DisplayNames([locale], { type: 'language' }));
      } catch {
        /* optional runtime locale */
      }
    }
    const seed = (tag: string) => {
      try {
        const loc = new Intl.Locale(tag);
        const canonical = loc.baseName.toLowerCase();
        for (const dn of providers) {
          const label = dn.of(loc.baseName)?.normalize('NFKC').trim();
          if (!label || /^unknown\b/i.test(label) || label.toLowerCase() === canonical) continue;
          const key = label.toLowerCase();
          // English exonyms are seeded first; later locale-specific homonyms
          // must not override their canonical mapping.
          if (!reverseNameIndex!.has(key)) reverseNameIndex!.set(key, canonical);
        }
      } catch {
        /* ignore unsupported language tags */
      }
    };
    for (let a = 97; a <= 122; a++) {
      for (let b = 97; b <= 122; b++) {
        seed(String.fromCharCode(a, b));
      }
    }
    // Common ISO 639-3-only languages and regional variants are seeded
    // explicitly; Intl.Locale still parses any directly supplied 3-letter code.
    for (const regional of [
      'en-US', 'en-GB', 'en-AU', 'en-IN', 'es-419', 'es-MX', 'es-ES',
      'pt-BR', 'pt-PT', 'fr-CA', 'fr-FR', 'zh-Hans', 'zh-Hant',
      'fil', 'yue', 'bho', 'mai', 'kok', 'doi', 'sat', 'brx', 'mni', 'raj',
      'syr', 'hif', 'nan', 'hak', 'ckb', 'tcy',
    ]) {
      seed(regional);
    }
  }
  return reverseNameIndex.get(nameLower.normalize('NFKC').trim().toLowerCase());
}

function cleanLanguageToken(raw: string): string {
  return raw
    .trim()
    .replace(/^\d+\s*[.)\-:]\s*/, '') // "1. English" -> "English"
    .replace(/[.\-_]*\[[^\]]*\]/g, '') // "en.[CC]" -> "en", "English [CC]" -> "English"
    .trim();
}

function resolveRegionSubtag(rawHint: string): string | null {
  const hint = rawHint.trim();
  if (!hint) return null;
  const lower = hint.toLowerCase();
  if (lower === 'latam' || lower === 'la' || lower === 'latin america') {
    return '419';
  }
  if (/^\d{3}$/.test(hint)) {
    const r = regionNames.of(hint);
    return r && r !== hint ? hint : null;
  }
  if (/^[a-zA-Z]{2}$/.test(hint)) {
    const upper = hint.toUpperCase();
    const r = regionNames.of(upper);
    return r && r.toUpperCase() !== upper ? upper : null;
  }
  return null;
}

function tryResolveLocaleTag(raw: string): { code: string; label: string } | null {
  const cleaned = cleanLanguageToken(raw);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (
    lower === 'original' ||
    lower === 'original audio' ||
    lower === 'default' ||
    lower === 'und' ||
    lower === 'unknown'
  ) {
    return { code: 'und', label: 'Original' };
  }
  if (lower === 'esla') {
    return tryResolveLocaleTag('es-419');
  }
  if (lower === 'ptbr') {
    return tryResolveLocaleTag('pt-BR');
  }

  // 1) Direct full-name lookup via runtime Intl.DisplayNames reverse index
  const byName = lookupCodeByLanguageName(lower);
  if (byName) {
    const loc = new Intl.Locale(byName);
    const label = displayNamesDialect.of(loc.baseName) || cleaned;
    return { code: byName, label };
  }

  // 2) Parenthetical regional/qualifier form: e.g. "Portuguese (BR)", "Spanish (LatAm)", "English (Forced)"
  const parenMatch = cleaned.match(/^([^(]+?)\s*\(([^)]+)\)\s*$/);
  if (parenMatch) {
    const basePart = parenMatch[1].trim();
    const regionPart = parenMatch[2].trim();
    const baseResolved = tryResolveLocaleTag(basePart);
    if (baseResolved && baseResolved.code !== 'und') {
      const primaryLang = baseResolved.code.split('-')[0];
      const regionSubtag = resolveRegionSubtag(regionPart);
      if (regionSubtag) {
        try {
          const regionalLoc = new Intl.Locale(`${primaryLang}-${regionSubtag}`);
          const canonicalCode = regionalLoc.baseName.toLowerCase();
          const regionalLabel = displayNamesDialect.of(regionalLoc.baseName) || baseResolved.label;
          return { code: canonicalCode, label: regionalLabel };
        } catch {
          /* fall back to base language */
        }
      }
      return baseResolved;
    }
  }

  // 3) Canonicalize ISO 639-1 / ISO 639-2 / BCP-47 tag via Intl.Locale
  const candidateTag = cleaned.replace(/_/g, '-');
  if (/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(candidateTag)) {
    try {
      const loc = new Intl.Locale(candidateTag);
      const base = loc.baseName;
      const code = base.toLowerCase();
      if (code === 'und') return { code: 'und', label: 'Original' };
      const label = displayNamesDialect.of(base);
      const hasKnownDisplayName = !!label && !/^unknown\b/i.test(label);
      if (hasKnownDisplayName && label.toLowerCase() !== candidateTag.toLowerCase()) {
        return { code, label };
      }
      if (!hasKnownDisplayName || label?.toLowerCase() === candidateTag.toLowerCase()) {
        return null;
      }
      if (label) return { code, label };
    } catch {
      /* fall through */
    }
  }

  return null;
}

/**
 * Common source-specific aliases that CLDR does not provide as language names.
 * The runtime reverse index below also covers endonyms in common source
 * languages; these aliases handle country names, informal labels, and observed
 * spellings that are not standard display names.
 *
 * A miss is still safe: the track keeps its label and is marked `und`.
 */
const NATIVE_LANGUAGE_ALIASES: Record<string, string> = {
  हिन्दी: 'hi', हिंदी: 'hi', hindi: 'hi',
  বাংলা: 'bn', bengali: 'bn', bangla: 'bn',
  ਪੰਜਾਬੀ: 'pa', punjabi: 'pa',
  اَلْعَرَبِيَّةُ: 'ar', العربية: 'ar', arabic: 'ar',
  தமிழ்: 'ta', tamil: 'ta',
  తెలుగు: 'te', telugu: 'te',
  മലയാളം: 'ml', malayalam: 'ml',
  ಕನ್ನಡ: 'kn', kannada: 'kn',
  मराठी: 'mr', marathi: 'mr',
  ગુજરાતી: 'gu', gujarati: 'gu',
  اردو: 'ur', urdu: 'ur',
  भोजपुरी: 'bho', bhojpuri: 'bho',
  मैथिली: 'mai', maithili: 'mai',
  कोंकणी: 'kok', konkani: 'kok',
  डोगरी: 'doi', dogri: 'doi',
  संताली: 'sat', santali: 'sat',
  बड़ो: 'brx', bodo: 'brx',
  मणिपुरी: 'mni', manipuri: 'mni',
  राजस्थानी: 'raj', rajasthani: 'raj',
  'फ़िजी हिंदी': 'hif', 'fiji hindi': 'hif',
  ತುಳು: 'tcy', tulu: 'tcy',
  // Exonyms the backends get wrong rather than foreign: citadel labels German
  // tracks "Germany", which is a country name, so Intl finds nothing.
  germany: 'de', deutsch: 'de',
  france: 'fr', français: 'fr', francais: 'fr',
  spain: 'es', español: 'es', espanol: 'es',
  italy: 'it', italiano: 'it',
  japan: 'ja', 日本語: 'ja',
  korea: 'ko', 한국어: 'ko',
  russia: 'ru', русский: 'ru',
  turkey: 'tr', türkçe: 'tr',
  netherlands: 'nl', nederlands: 'nl',
  poland: 'pl', polski: 'pl',
  portugal: 'pt', português: 'pt', portugues: 'pt',
  filipino: 'fil', tagalog: 'fil',
  farsi: 'fa', persian: 'fa', فارسی: 'fa',
  mandarin: 'zh', cantonese: 'yue',
  'latin american spanish': 'es-419', 'spanish (latin america)': 'es-419', castellano: 'es',
  'brazilian portuguese': 'pt-BR',
  'bahasa indonesia': 'id', 'bahasa melayu': 'ms', 'tiếng việt': 'vi',
  ไทย: 'th', ελληνικά: 'el', עברית: 'he', українська: 'uk',
  '简体中文': 'zh-Hans', '繁體中文': 'zh-Hant',
  नेपाली: 'ne', සිංහල: 'si', မြန်မာ: 'my', ភាសាខ្មែរ: 'km', ພາສາລາວ: 'lo',
  አማርኛ: 'am', kiswahili: 'sw', 'oriya': 'or', odia: 'or',
};

function nativeAliasCode(raw: string): string | null {
  const key = raw.normalize('NFKC').trim().toLowerCase().replace(/\s*\(.*\)\s*$/, '').replace(/\s+/g, ' ');
  return NATIVE_LANGUAGE_ALIASES[key] ?? null;
}

let embeddedNameIndex: Map<string, string> | null = null;
let embeddedNamePattern: RegExp | null = null;

function escapeRegex(value: string): string {
  const meta = new Set(['^', '$', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|']);
  const slash = String.fromCharCode(92);
  return [...value].map(char => meta.has(char) ? `${slash}${char}` : char).join('');
}

function embeddedLanguageNames(): { codes: Map<string, string>; pattern: RegExp } {
  if (!embeddedNameIndex || !embeddedNamePattern) {
    // Reuse runtime ISO-639/CLDR names across common display locales instead
    // of maintaining a separate language-name table in every source adapter.
    lookupCodeByLanguageName('');
    const names = new Map(reverseNameIndex ?? []);
    for (const [name, code] of Object.entries(NATIVE_LANGUAGE_ALIASES)) {
      names.set(name.toLowerCase(), code.toLowerCase());
    }
    const alternatives = [...names.keys()]
      .filter(name => name.length >= 3)
      .sort((a, b) => b.length - a.length)
      .map(escapeRegex);
    const slash = String.fromCharCode(92);
    const boundary = `[${slash}p{L}${slash}p{N}]`;
    embeddedNameIndex = names;
    embeddedNamePattern = new RegExp(
      `(?<!${boundary})(${alternatives.join('|')})(?!${boundary})`,
      'giu',
    );
  }
  return { codes: embeddedNameIndex, pattern: embeddedNamePattern };
}

/**
 * Extract every language that is explicitly named in a provider/manifest label.
 *
 * Labels often combine the language with a quality or source suffix (for
 * example `1080p Hindi Audio`, `English-2`, or `[Japanese] | 720p`). A strict
 * whole-string locale parse misses those labels. We scan only standalone BCP-47
 * codes and runtime-known language names; unknown lane names and numbers remain
 * unknown rather than being guessed as a language.
 */
export function extractLanguageCodes(raw?: string | null): string[] {
  if (raw === undefined || raw === null) return [];
  const text = String(raw).normalize('NFKC').trim();
  if (!text) return [];
  const out: string[] = [];
  const { codes, pattern } = embeddedLanguageNames();
  const chunks = text.split(/[|·,;/]+/).flatMap(value => value.split(String.fromCharCode(10))).map(value => value.trim()).filter(Boolean);
  for (const chunk of chunks) {
    const chunkCodes = new Set<string>();
    const add = (value: string) => {
      const code = normalizeLang(value).code;
      if (code && code !== 'und') chunkCodes.add(code);
    };
    // Preserve a regional code before matching embedded base language names.
    add(chunk);
    // Bracketed values may be a language name or a BCP-47 tag (e.g. [pt-BR]).
    let bracketStart = 0;
    while ((bracketStart = chunk.indexOf('[', bracketStart)) >= 0) {
      const bracketEnd = chunk.indexOf(']', bracketStart + 1);
      if (bracketEnd < 0) break;
      const bracketValue = chunk.slice(bracketStart + 1, bracketEnd).trim();
      add(bracketValue);
      // The live Nxsha API puts compact audio-language pairs in filenames such
      // as `[EN+JA]`. Two-letter tokens embedded in arbitrary prose remain
      // intentionally ambiguous; accept them only in an explicit bracketed
      // language list, where each member is a standalone locale/code.
      if (COMPACT_BRACKET_LANGUAGE_LIST.test(bracketValue)) {
        for (const language of bracketValue.split(/\s*[+&]\s*/)) add(language);
      }
      bracketStart = bracketEnd + 1;
    }
    const cleaned = cleanLanguageToken(chunk);
    if (cleaned && !/[\[\]()]/.test(chunk)) add(cleaned);
    const withoutNumericQualifier = cleaned.replace(/([_-])[0-9]+$/, '');
    if (withoutNumericQualifier !== cleaned) add(withoutNumericQualifier);
    const tokens = [...chunk.matchAll(/(?<![A-Za-z0-9])[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*(?![A-Za-z0-9])/g)];
    for (const token of tokens) {
      const rawCode = token[0];
      // A two-letter token is accepted as a code only when the entire chunk is
      // that token, avoiding ISO country codes such as BR in Portuguese (BR).
      if (/^[A-Za-z]{2}$/.test(rawCode) && rawCode.toLowerCase() !== chunk.toLowerCase()) continue;
      const normalized = normalizeLang(rawCode);
      if (normalized.code !== 'und' && normalized.label.toLowerCase() !== rawCode.toLowerCase()) add(normalized.code);
    }
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(chunk)) !== null) {
      const code = codes.get(match[1].normalize('NFKC').toLowerCase());
      if (code) add(code);
    }
    // If a regional label resolves to e.g. pt-BR, do not also report the
    // embedded generic name Portuguese as a second audio track.
    for (const code of [...chunkCodes]) {
      const base = code.split('-')[0];
      if (code !== base && chunkCodes.has(base)) chunkCodes.delete(base);
    }
    for (const code of chunkCodes) if (!out.includes(code)) out.push(code);
  }
  return out;
}

export function normalizeLang(raw?: string | null, explicitLabel?: string | null): { code: string; label: string } {
  const fromRaw = raw ? tryResolveLocaleTag(String(raw)) : null;
  if (fromRaw && fromRaw.code !== 'und') return fromRaw;

  const fromLabel = explicitLabel ? tryResolveLocaleTag(String(explicitLabel)) : null;
  if (fromLabel && fromLabel.code !== 'und') return fromLabel;

  // Native-script / country-name labels that Intl cannot resolve.
  for (const candidate of [explicitLabel, raw]) {
    if (!candidate) continue;
    const code = nativeAliasCode(String(candidate));
    if (code) {
      try {
        const dn = new Intl.DisplayNames(['en'], { type: 'language' });
        const label = dn.of(code) ?? String(candidate);
        return { code, label };
      } catch {
        return { code, label: String(candidate) };
      }
    }
  }

  if (fromRaw) return fromRaw;
  if (fromLabel) return fromLabel;

  const cleaned = cleanLanguageToken(String(raw ?? ''));
  if (cleaned) {
    return {
      code: 'und',
      label: cleanLanguageToken(String(explicitLabel ?? '')) || cleaned,
    };
  }
  return { code: 'und', label: cleanLanguageToken(String(explicitLabel ?? '')) || 'Original' };
}
