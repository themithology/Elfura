import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const controls = readFileSync(new URL('../../src/ui/controls.ts', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../../src/ui/styles.css', import.meta.url), 'utf8');

assert.match(controls, /shell\.addEventListener\('focusin',\s*\(\)\s*=>\s*this\.showUI\(\)\)/);
assert.match(controls, /document\.activeElement !== this\.player\.shell/);
assert.match(controls, /'arrowup',\s*'arrowdown',\s*'arrowleft',\s*'arrowright',\s*'enter',\s*'select',\s*'tab',\s*' ',\s*'mediaplaypause'/);
assert.match(controls, /shell\.querySelectorAll<HTMLElement>\([\s\S]*?button:not\(\[disabled\]\)[\s\S]*?input\[type="range"\]/);
assert.match(controls, /controls\[next\]\.focus\(\)/);
assert.match(styles, /\.elf-shell button:focus-visible,[\s\S]*?outline: 2px solid #fff/);

// Keep the latest-main dynamic audio/server UX intact during visual restyles.
assert.match(controls, /el\('button', 'elf-btn elf-audio-quick'\)/);
assert.match(controls, /data-icon="translate" aria-hidden="true">\$\{I\.translate\}/,
  'the adjacent Audio control uses the compact A/文 translate icon');
assert.match(controls, /class="elf-translate-card elf-translate-card-front"[\s\S]*?class="elf-translate-a"/,
  'the player ships the front translation card and its A glyph inline');
assert.match(controls, /private syncAudioQuickLabel\(\): void \{[\s\S]*?this\.player\.getAudioTracks\(\)[\s\S]*?this\.player\.getSources\(\)/);
assert.match(controls, /`Audio: \$\{label\}\. Open audio selector`/);
assert.match(controls, /private syncSubtitleQuickLabel\(\): void \{[\s\S]*?Subtitles: \$\{label\}\. Open subtitle selector/);
assert.match(controls, /this\.subtitleQuickBtn = el\('button', 'elf-btn elf-audio-quick elf-subtitle-quick'\)/);
assert.match(controls, /bus\.on\('server:switch',[\s\S]*?Server failed\. Trying another option/);
assert.match(controls, /row\.classList\.add\('elf-audio-option'\)/);
assert.match(styles, /\.elf-menu-item\.elf-audio-option\[data-selected='true'\][\s\S]*?border-color: #fff/);
assert.match(controls, /this\.audioStartPicker = el\('div', 'elf-audio-start-picker'\)/);
assert.match(controls, /audioStartClose\.onclick = \(\) => this\.hideAudioStartPicker\(true\)/);
assert.match(controls, /private syncAudioStartPicker\(\): void \{[\s\S]*?this\.player\.getAudioTracks\(\)[\s\S]*?tracks\.length < 2[\s\S]*?this\.hasStartedPlayback/);
assert.match(controls, /private syncAudioStartPicker\(\): void \{[\s\S]*?tracks\.length < 2 \|\| !this\.player\.getState\(\)\.fullscreen[\s\S]*?this\.hideAudioStartPicker\(false\)/,
  'the startup audio choices stay hidden outside fullscreen');
assert.match(controls, /bus\.on\('fullscreen',[\s\S]*?this\.syncAudioStartPicker\(\)/,
  'fullscreen entry/exit immediately resynchronizes the startup audio choices');
assert.match(styles, /\.elf-shell:not\(\[data-fullscreen='true'\]\) \.elf-audio-start-picker \{\s*display: none;\s*\}/,
  'CSS also prevents the startup choices from appearing outside fullscreen');
assert.match(controls, /private renderAudioStartPicker\(\): void \{[\s\S]*?this\.player\.getAudioTracks\(\)[\s\S]*?option\.dataset\.selected = String\(selected\)[\s\S]*?this\.player\.setAudio\(track\.id\)/);
assert.match(controls, /const AUDIO_START_PICKER_AUTO_HIDE_MS = 7_000/);
assert.match(controls, /private scheduleAudioStartPickerAutoHide\(delayMs = AUDIO_START_PICKER_AUTO_HIDE_MS\)[\s\S]*?window\.setTimeout/);
assert.match(controls, /scheduleAudioStartPickerAutoHide\(AUDIO_START_PICKER_AFTER_SELECTION_MS\)/);
assert.match(styles, /\.elf-audio-start-picker\[data-visible='true'\][\s\S]*?pointer-events: auto/);
assert.match(controls, /bottomDock\.insertBefore\(this\.audioStartPicker, this\.timelineRow\)/,
  'startup audio choices are in the dock flow above the seek timeline');
assert.match(styles, /\.elf-audio-start-picker \{[\s\S]*?z-index: 8;[\s\S]*?width: min\(92%, 680px\)[\s\S]*?height: 0;[\s\S]*?background: transparent;[\s\S]*?transition: height 240ms/,
  'the selector expands as a compact transparent row without overlaying the progress rail');
assert.match(styles, /\.elf-ep-wheel-overlay \{[\s\S]*?z-index: 9;/,'the episode selector must remain above the startup audio choices');
const selectedAudioOptionRule = styles.match(/\.elf-audio-start-option\[data-selected='true'\]\s*\{[^}]*\}/)?.[0] ?? '';
assert.match(selectedAudioOptionRule, /background: rgba\(255, 255, 255, 0\.16\);[^}]*color: #fff;[^}]*font-weight: 700;/,
  'the selected language gets a subtle rounded highlight like the reference');
assert.doesNotMatch(selectedAudioOptionRule, /background: #f5f5f6/,
  'the selected highlight stays translucent rather than a bright solid chip');
assert.match(styles, /\.elf-audio-start-close \{[^}]*border: 0;[^}]*background: transparent;/,
  'the close affordance stays a plain X without its own button circle');

assert.match(controls, /import \{ solarIcon \} from '\.\/solar-icons'/);
assert.match(controls, /button\.dataset\.twist = direction/);
assert.match(controls, /e\.key === 'ArrowRight'\) this\.skipAndTwist\('fwd', step\)/);
assert.match(controls, /new ResizeObserver\(syncGliderPosition\)/);
assert.match(controls, /group\.appendChild\(glider\)/);
assert.match(controls, /drawerHeading\('Audio', I\.headphonesDuotone\)/);
assert.match(controls, /drawerHeading\('Subtitles', I\.subtitlesDuotone\)/);
assert.match(controls, /panelNavEl = el\('nav', 'elf-panel-nav'\)/);
assert.match(controls, /detail: 'Speed, picture, sound'/);
assert.match(controls, /private renderPlayback\(\): void \{[\s\S]*?this\.renderSpeed\(\)[\s\S]*?this\.renderPicture\(\)[\s\S]*?this\.renderSound\(\)/);
assert.doesNotMatch(controls.match(/private renderPlayback\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? '', /renderQuality\(|renderSources\(|getAudioTracks/,
  'Settings must not repeat quality, server, or audio-track selectors');
assert.match(controls, /private renderQualityPanel\(\): void \{[\s\S]*?this\.renderQuality\(\)[\s\S]*?this\.renderSources\(\)/);
assert.match(controls, /private renderSubtitles\(\): void/);
assert.doesNotMatch(controls.match(/private renderSubtitles\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? '', /getSubtitleTracks\(|subtitle-tracks/,
  'Settings keeps subtitle style and sync preferences, not a duplicate track picker');
assert.match(controls, /private renderTracks\(\): void \{[\s\S]*?elf-track-grid[\s\S]*?grid\.append\(audioSection, subtitleSection\)/);
assert.match(controls, /this\.qualityTopBtn\.onclick = \(\) => this\.togglePanel\('quality', 'quality'\)/);
assert.match(controls, /this\.subtitleQuickBtn\.onclick = \(\) => this\.togglePanel\('tracks', 'subtitle-tracks'\)/);
assert.match(controls, /syncRange\.type = 'range'[\s\S]*?syncRange\.min = '-30'[\s\S]*?syncRange\.max = '30'/);
assert.match(controls, /this\.qualityTopBtn\.hidden = false/);
assert.match(styles, /\.elf-panel\[data-mode='tracks'\][\s\S]*?grid-template-columns: minmax\(0, 1fr\)/);
assert.match(styles, /\.elf-panel\[data-mode='quality'\][\s\S]*?display: none/);
assert.match(styles, /\.elf-source-row \{ display: none !important; \}/);
assert.match(styles, /\.elf-top \.elf-quality-trigger \.elf-top-meta \{ display: inline/);
assert.match(controls, /\{ value: 'stretch', label: 'Stretch' \}/);
assert.match(controls, /'Brightness',[\s\S]*?this\.player\.shell\.style\.setProperty\('--elf-picture-brightness'/);
assert.match(styles, /data-zoom='stretch'[\s\S]*?object-fit: fill/);
assert.match(styles, /filter: brightness\(var\(--elf-picture-brightness, 1\)\)/);
assert.match(controls, /focusPanelSection\(focusSection\)/);
assert.match(styles, /container-type: size/);
assert.match(styles, /@container elf-player \(max-width: 620px\)/);
assert.match(styles, /\.elf-panel-body \{[\s\S]*?overflow: auto/);
assert.match(styles, /\.elf-skip10-btn\[data-twist='back'\] svg/);
assert.match(styles, /\.elf-pill-glider/);
assert.match(styles, /\.elf-scrub-fill\s*\{[^}]*background: rgba\(255, 255, 255, 0\.72\)/);
assert.match(styles, /\.elf-segment\s*\{[^}]*background: rgba\(255, 255, 255, 0\.1\)/);
assert.match(styles, /\.elf-segment::before,[\s\S]*?\.elf-segment::after[\s\S]*?background: rgba\(0, 0, 0, 0\.88\)/);
assert.doesNotMatch(styles, /rgba\(255, 208, 0, 0\.72\)|rgba\(168, 85, 247, 0\.75\)/);

console.log('✓ TV remote navigation, Solar controls, neutral segmented seeking, and skip twists hold.');
