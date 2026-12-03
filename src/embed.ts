/**
 * Elfura Player — embed entry
 * ===========================
 * The iframe surface. It passes NO options: everything arrives through the URL
 * (see core/params.ts), which is what makes the embed and the JS SDK the same
 * product with one schema.
 *
 *   <iframe src="https://play.example.com/embed.html?src=...&lang=hi&color=00b4ff"
 *           allow="autoplay; fullscreen; picture-in-picture"
 *           allowfullscreen></iframe>
 */

import { Elfura } from './index';
import { shouldReportPlaybackFailure } from './core/playback-analytics';

const host = document.getElementById('player');
if (!host) throw new Error('[elfura] embed.html requires <div id="player">');

const mounted = Elfura.mount(host, {});

// Let the host page learn about us without polling.
window.addEventListener('load', () => {
  document.body.dataset.ready = 'true';
});

// Escape hatch for debugging from the console, namespaced so it never collides.
declare global {
  interface Window {
    __elfura?: typeof mounted;
  }
}
window.__elfura = mounted;

// The server issues an opaque, title-bound analytics ticket for embed pages.
// Calls are fire-and-forget and never delay resolving or starting playback.
const analyticsTicket = (window as unknown as { __ELFURA_BOOT__?: { analyticsTicket?: string } }).__ELFURA_BOOT__?.analyticsTicket;
if (analyticsTicket) {
  // A button tap is not a stream attempt. Only a selected source (or direct
  // embed URL) can make an exhausted-source error a playback failure.
  let sourceAttempted = Boolean(mounted.player.config.src);
  let failureSent = false;
  mounted.player.bus.on('sourceChange', () => { sourceAttempted = true; });
  mounted.player.video.addEventListener('loadstart', () => {
    if (mounted.player.config.src || mounted.player.video.currentSrc) sourceAttempted = true;
  });

  const send = (event: 'play' | 'heartbeat' | 'stop' | 'failure') => {
    void fetch('/api/v1/analytics', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: analyticsTicket, event, title: mounted.player.getMediaInfo()?.title }), keepalive: true,
    }).catch(() => {});
  };
  mounted.player.video.addEventListener('playing', () => send('play'));
  mounted.player.video.addEventListener('pause', () => send('stop'));
  mounted.player.video.addEventListener('ended', () => send('stop'));
  window.addEventListener('pagehide', () => send('stop'));
  mounted.player.bus.on('error', (data) => {
    const code = (data as { code?: string })?.code;
    if (!failureSent && shouldReportPlaybackFailure(code, sourceAttempted)) {
      failureSent = true;
      send('failure');
    }
  });
  window.setInterval(() => {
    const video = mounted.player.video;
    if (!video.paused && !video.ended && video.readyState >= 2) send('heartbeat');
  }, 20_000);
}
