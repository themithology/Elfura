/**
 * Pop-under ad policy
 * ===================
 * Ads exist for one reason: keeping the servers alive. The operator's admin
 * panel is the single authority — period:
 *
 *  - the master switch turns ads off for the whole install;
 *  - any site (including the project's own domains) can be marked ad-free
 *    individually, and only there;
 *
 * There are NO hardcoded exemptions: no brand-domain list, no localhost /
 * private-address carve-out, no "no referrer, no ad" rule. Ads are served
 * everywhere; the panel decides whose are removed.
 *
 * The live provider tag ships as a static snippet pasted into the HTML
 * documents right after <head>, wrapped in `<!-- elfura-popunder -->`
 * markers so the server can strip it per request for panel-exempt sites.
 * A secondary injectable script URL (ELFURA_POPUNDER_SRC, default off) can
 * still be injected into embeds on top.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Owner domains. NOT an ad decision anymore (the panel owns those) — kept
 * for roxy-store, so a stray ban click in the panel can never black out the
 * project's own sites.
 */
export const ALWAYS_AD_FREE = ['theogpiratebot.online', 'theogpiratebot.to'];

/**
 * Injectable pop-under URL for embeds. '' (the default) disables injection —
 * the live provider tag is the static snippet in the HTML documents.
 * Override with ELFURA_POPUNDER_SRC.
 */
export const DEFAULT_POPUNDER_SRC = '';

export interface AdSettings {
  /** Master switch from the admin panel. */
  enabled: boolean;
  /** Sites (bare hosts) that must never receive the ad tag. */
  adFreeSites: string[];
}

export interface AdDecision {
  serve: boolean;
  /** Operator-facing reason; never sent to a browser. */
  reason: string;
  /** Script URL to inject, or '' when nothing should be injected. */
  src: string;
}

export function popunderSrc(): string {
  const raw = process.env.ELFURA_POPUNDER_SRC;
  if (raw === undefined) return DEFAULT_POPUNDER_SRC;
  return raw.trim();
}

/** Lower-cased bare host: no scheme, no port, no leading `www.`, no trailing dot. */
export function normalizeHost(value: unknown): string {
  let host = String(value ?? '').trim().toLowerCase();
  if (!host) return '';
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // strip scheme if a URL slipped in
  host = host.split('/')[0].split('?')[0].split('#')[0];
  host = host.replace(/^.*@/, ''); // userinfo
  if (host.startsWith('[')) {
    host = host.slice(1, host.indexOf(']') === -1 ? undefined : host.indexOf(']'));
  } else if ((host.match(/:/g) ?? []).length >= 2) {
    // Bare IPv6 literal like ::1 — no port to strip.
  } else {
    host = host.split(':')[0]; // host:port
  }
  host = host.replace(/\.$/, '').replace(/^www\./, '');
  return host;
}

/** `example.com` also covers `player.example.com`. */
export function siteMatches(host: string, list: readonly string[]): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  return list.some((entry) => {
    const e = normalizeHost(entry);
    return !!e && (h === e || h.endsWith(`.${e}`));
  });
}

export function decideAds(
  args: { parentSite?: string; requestHost?: string },
  settings: AdSettings,
): AdDecision {
  const src = popunderSrc();
  if (!src) return { serve: false, reason: 'disabled by ELFURA_POPUNDER_SRC', src: '' };
  if (!settings.enabled) return { serve: false, reason: 'switched off in the admin panel', src: '' };
  // The panel is the only authority: no brand list, no localhost carve-out,
  // no referrer requirement — ads everywhere, exemptions only via adFreeSites.
  const parent = normalizeHost(args.parentSite);
  if (parent && siteMatches(parent, settings.adFreeSites)) {
    return { serve: false, reason: `${parent} is marked ad-free`, src: '' };
  }
  return { serve: true, reason: `ads for ${parent || 'direct visits'}`, src };
}

/** Panel policy for the static snippet — the only ad decision that matters. */
export function staticAdsAllowed(settings: AdSettings, parentSite: unknown): boolean {
  if (!settings.enabled) return false;
  const parent = normalizeHost(parentSite);
  if (parent && siteMatches(parent, settings.adFreeSites)) return false;
  return true;
}

/** Remove the marked static pop-under block (panel-exempt requests). */
export function stripPopunderTag(html: string): string {
  return html.replace(/<!-- elfura-popunder -->[\s\S]*?<!-- \/elfura-popunder -->\s*/g, '');
}

/** The tag itself. `data-cfasync` keeps Cloudflare Rocket Loader off it. */
export function popunderTag(src: string): string {
  if (!src) return '';
  const safe = src.replace(/["<>\\]/g, '');
  return `<script data-cfasync="false" type="text/javascript" src="${safe}" async></script>`;
}

export class AdSettingsStore {
  private settings: AdSettings;
  private file: string;
  /** mtime:size of the last disk read — cheap change detection. */
  private stamp = '';

  constructor(directory = process.env.ROXY_DATA_DIR || path.join(process.cwd(), 'data')) {
    this.file = path.join(directory, 'ad-settings.json');
    this.settings = { enabled: true, adFreeSites: [] };
    this.reloadFromDisk(true);
  }

  /**
   * Panel writes land on whichever process handled them (cluster worker,
   * second role, …). Every process sharing this data dir must see those
   * writes without a restart, so get() re-reads when the file changed.
   */
  private reloadFromDisk(force = false): void {
    try {
      const st = fs.statSync(this.file);
      const stamp = `${st.mtimeMs}:${st.size}`;
      if (!force && stamp === this.stamp) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AdSettings>;
      const next: AdSettings = { enabled: true, adFreeSites: [] };
      if (typeof raw.enabled === 'boolean') next.enabled = raw.enabled;
      if (Array.isArray(raw.adFreeSites)) {
        next.adFreeSites = raw.adFreeSites
          .map((site) => normalizeHost(site))
          .filter(Boolean)
          .slice(0, 2000);
      }
      this.settings = next;
      this.stamp = stamp;
    } catch {
      /* missing/unreadable/corrupt: keep current in-memory state */
    }
  }

  get(): AdSettings {
    this.reloadFromDisk();
    return { enabled: this.settings.enabled, adFreeSites: [...this.settings.adFreeSites] };
  }

  setEnabled(enabled: boolean): AdSettings {
    this.settings.enabled = !!enabled;
    this.flush();
    return this.get();
  }

  /** Add or remove a site. Returns the resulting settings. */
  setSiteAdFree(site: unknown, adFree: boolean): AdSettings {
    const host = normalizeHost(site);
    if (!host) return this.get();
    const set = new Set(this.settings.adFreeSites);
    if (adFree) set.add(host);
    else set.delete(host);
    this.settings.adFreeSites = [...set].sort().slice(0, 2000);
    this.flush();
    return this.get();
  }

  private flush(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      const st = fs.statSync(this.file);
      this.stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      /* settings stay in memory for this boot */
    }
  }
}
