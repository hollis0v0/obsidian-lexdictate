'use strict';

const obsidian = require('obsidian');
const {
  Plugin, PluginSettingTab, Setting, ItemView, MarkdownView,
  Notice, TFile, requestUrl, setIcon,
} = obsidian;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const VIEW_TYPE = 'lexdictate-view';

const DEFAULT_SETTINGS = {
  enabled: false,
  pythonPath: 'python',
  voiceEn: 'en-US-AvaMultilingualNeural',
  voiceDe: 'de-DE-TanjaNeural',
  voiceZh: 'zh-CN-XiaoxiaoNeural',
  forceVoice: '',
  rate: -5,
  hoverPeekMs: 2500,
  autoPlay: false,
  followCursor: false,
  linkReveal: false,
  minSentenceLength: 18,
  apiKey: '',
  apiUrl: 'https://api.deepseek.com/chat/completions',
  model: 'deepseek-chat',
  translateTimeoutMs: 25000,
  cacheDir: '.ai-cache/lexdictate',
};

/* ------------------------------------------------------------------ */
/* Text processing: Markdown cleaning with source offsets + smart sentence splitting                  */
/* ------------------------------------------------------------------ */

function maskPreservingNewlines(text, regexes) {
  let out = text;
  for (const re of regexes) {
    out = out.replace(re, (m) => m.replace(/[^\n]/g, ' '));
  }
  return out;
}

function findLinkClose(s, bracketStart) {
  // bracketStart must point to '['; depth starts at 0 and increments on nested '['
  let depth = 0;
  for (let i = bracketStart; i < s.length; i++) {
    if (s[i] === '[') depth++;
    else if (s[i] === ']') {
      depth--;
      if (depth === 0) {
        const labelEnd = i;
        if (s[i + 1] === '(') {
          // Support balanced parentheses inside URLs, e.g. (disambiguation)
          let p = 0;
          for (let j = i + 2; j < s.length; j++) {
            if (s[j] === '(') p++;
            else if (s[j] === ')') {
              if (p === 0) return { labelEnd, end: j + 1 };
              p--;
            }
          }
        }
        return { labelEnd, end: i + 1 };
      }
    }
  }
  return null;
}

function cleanInline(s) {
  const chars = [];
  const map = [];
  const push = (str, from) => {
    for (let k = 0; k < str.length; k++) {
      chars.push(str[k]);
      map.push(from + k);
    }
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];

    // Escapes: drop the backslash and keep the literal character (\[ -> [; \* -> *)
    // Special case: remove escaped citation markers \[1\], \[^x\], \[@key\] entirely
    if (c === '\\' && i + 1 < s.length && /[\\`*_~\[\]()#+\-.!>|]/.test(s[i + 1])) {
      if (s[i + 1] === '[') {
        const be = s.indexOf(']', i + 2);
        if (be > -1) {
          const inner = s.slice(i + 2, be).replace(/\\$/, '');
          if (/^\d+$/.test(inner) || /^\^[^\]]+$/.test(inner) || /^@[^\]]+$/.test(inner) ||
              /^[A-Z][A-Za-z]+\s?\d{4}[a-z]?$/.test(inner) || /^[ xX]$/.test(inner)) {
            i = be + 1;
            continue;
          }
        }
      }
      push(s[i + 1], i + 1);
      i += 2;
      continue;
    }

    // Images ![alt](url): remove entirely so URLs never enter segments
    if (c === '!' && s[i + 1] === '[') {
      const e = findLinkClose(s, i + 1);
      if (e) { i = e.end; continue; }
    }
    if (c === '[') {
      // Wikilinks [[target]] / [[target|alias]]: keep the display text
      if (s[i + 1] === '[') {
        const close = s.indexOf(']]', i + 2);
        if (close > -1) {
          const inner = s.slice(i + 2, close);
          const bar = inner.indexOf('|');
          const label = bar >= 0 ? inner.slice(bar + 1) : inner;
          push(label, i + 2 + (bar >= 0 ? bar + 1 : 0));
          i = close + 2;
          continue;
        }
      }
      // Footnotes [^x], citations [@key] / [1] / [Smith2020], task markers [x]: remove entirely
      const be = s.indexOf(']', i + 1);
      if (be > -1) {
        const inner = s.slice(i + 1, be);
        if (/^\^[^\]]+$/.test(inner) || /^@[^\]]+$/.test(inner) ||
            /^\d+$/.test(inner) || /^[A-Z][A-Za-z]+\s?\d{4}[a-z]?$/.test(inner) ||
            /^[ xX]$/.test(inner)) {
          i = be + 1;
          continue;
        }
      }
      // Regular links [label](url): keep the label (recursively cleaned), remove the URL
      const e = findLinkClose(s, i);
      if (e) {
        const labelStart = i + 1;
        const inner = cleanInline(s.slice(labelStart, e.labelEnd));
        for (let k = 0; k < inner.text.length; k++) {
          chars.push(inner.text[k]);
          map.push(labelStart + inner.map[k]);
        }
        i = e.end;
        continue;
      }
    }
    // Inline math $...$
    if (c === '$' && s[i + 1] && s[i + 1] !== '$') {
      const j = s.indexOf('$', i + 1);
      if (j > i + 1) { push(s.slice(i + 1, j), i + 1); i = j + 1; continue; }
    }
    // Paired emphasis markers == ** __ ~~
    if ((c === '=' && s[i + 1] === '=') ||
        (c === '*' && s[i + 1] === '*') ||
        (c === '_' && s[i + 1] === '_') ||
        (c === '~' && s[i + 1] === '~')) { i += 2; continue; }
    // Single-character formatting markers (code backticks, superscript ^)
    if (c === '`' || c === '*' || c === '_' || c === '~' || c === '^') { i++; continue; }
    // HTML tags
    if (c === '<') {
      const m = /^<[^>]+>/.exec(s.slice(i));
      if (m) { i += m[0].length; continue; }
    }
    // HTML entities
    if (c === '&') {
      const m = /^&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/.exec(s.slice(i));
      if (m) {
        const ent = m[0];
        let rep = ' ';
        if (ent === '&amp;') rep = '&';
        else if (ent === '&lt;') rep = '<';
        else if (ent === '&gt;') rep = '>';
        else if (ent === '&quot;') rep = '"';
        else if (ent === '&apos;') rep = "'";
        else if (/^&#\d+;$/.test(ent)) rep = String.fromCharCode(parseInt(ent.slice(2, -1), 10));
        push(rep, i);
        i += ent.length;
        continue;
      }
    }
    // Obsidian tags #tag (only at word start)
    if (c === '#' && i + 1 < s.length && /[A-Za-z]/.test(s[i + 1]) && (i === 0 || /\s/.test(s[i - 1]))) {
      const m = /^#[A-Za-z][\w/-]*/.exec(s.slice(i));
      if (m) { i += m[0].length; continue; }
    }
    push(c, i);
    i++;
  }
  return { text: chars.join(''), map };
}

function splitBlock(text, map) {
  const work = text.split('');
  const masked = new Array(text.length).fill(false);
  const markDot = (idx) => { if (idx >= 0 && idx < masked.length) masked[idx] = true; };
  let m;

  // Ellipses: replace all but the final dot with placeholders to avoid false splits
  const ellipsis = /\.\.\.+/g;
  while ((m = ellipsis.exec(text))) {
    for (let k = m.index; k < m.index + m[0].length - 1; k++) work[k] = '\u0002';
  }
  // Dots after common abbreviations, decimals and single-letter initials are not split points
  const abbr = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|Hon|Rev|e\.g|i\.e|etc|et al|viz|vs|cf|s\.t|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Mon|Tue|Wed|Thu|Fri|Sat|Sun|Fig|Eq|No|p|pp|vol|sec|ch|U\.S|U\.K|N\.Y|a\.m|p\.m)\./gi;
  while ((m = abbr.exec(text))) markDot(m.index + m[0].length - 1);
  const decimal = /\d\.\d/g;
  while ((m = decimal.exec(text))) markDot(m.index + 1);
  const initial = /(?:^|\s)([A-Za-z])\./g;
  while ((m = initial.exec(text))) markDot(m.index + m[0].length - 1);

  const w = work.join('');
  const bounds = [];
  let start = 0;
  const commit = (end) => {
    if (end > start) bounds.push([start, end]);
    start = end;
  };
  for (let i = 0; i < w.length; i++) {
    if (masked[i] || !/[.!?。！？]/.test(w[i])) continue;
    let j = i + 1;
    while (j < w.length && /["'”’)\]】》]/.test(w[j])) j++;
    if (j >= w.length) continue;
    if (/\s/.test(w[j])) {
      let k = j;
      while (k < w.length && /\s/.test(w[k])) k++;
      if (k < w.length && /[A-Z\u4e00-\u9fff“"']/.test(w[k])) commit(i + 1);
    } else if (/[。！？]/.test(w[i]) && /[\u4e00-\u9fff“"']/.test(w[j])) {
      commit(i + 1);
    }
  }
  if (start < w.length) commit(w.length);

  return bounds.map(([s, e]) => {
    let a = s, b = e;
    while (a < b && /\s/.test(w[a])) a++;
    while (b > a && /\s/.test(w[b - 1])) b--;
    if (b <= a || map[a] === undefined || map[b - 1] === undefined) return null;
    return {
      text: w.slice(a, b).replace(/\u0002/g, '.'),
      start: map[a],
      end: map[b - 1] + 1,
    };
  }).filter(Boolean);
}

function parseSentences(raw, minLength) {
  const src = raw.replace(/\r\n/g, '\n');
  const masked = maskPreservingNewlines(src, [
    /^---\n[\s\S]*?\n---\n/,
    /```[\s\S]*?```/g,
    /~~~[\s\S]*?~~~/g,
    /<!--[\s\S]*?-->/g,
    /%%[\s\S]*?%%/g,
    /\$\$[\s\S]*?\$\$/g,
  ]);
  const lines = masked.split('\n');
  const lineStarts = [];
  let acc = 0;
  for (const line of lines) { lineStarts.push(acc); acc += line.length + 1; }

  const rawSentences = [];
  let blockChars = [];
  let blockMap = [];
  const flush = () => {
    if (blockChars.length) {
      rawSentences.push(...splitBlock(blockChars.join(''), blockMap));
      blockChars = [];
      blockMap = [];
    }
  };

  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln];
    const t = line.trim();
    const skip = !t ||
      /^#{1,6}\s/.test(t) ||
      /^[-*]{3,}$/.test(t) ||
      /^\|/.test(t) ||
      /^https?:\/\//.test(t) ||
      (t.includes(' · ') && /\b(19|20)\d{2}\b/.test(t)) ||
      /^!\[[^\]]*\]\([^)]*\)\s*$/.test(t) ||
      (/^\*[^*]+\*\s*$/.test(t) && t.length < 240) ||
      /^\[\^[^\]]+\]:/.test(t) ||
      (/^\\!?\[/.test(t) && (t.match(/\]\(https?:\/\//g) || []).length >= 2);
    if (skip) { flush(); continue; }

    const trimmedLeft = line.replace(/^\s+/, '');
    const leadingWs = line.length - trimmedLeft.length;
    let rest = trimmedLeft;
    let prefix = 0;
    for (;;) {
      const q = /^>\s?/.exec(rest);
      if (!q) break;
      prefix += q[0].length;
      rest = rest.slice(q[0].length);
    }
    const lm = /^(?:[-*+]\s+|\d+[.)]\s+)/.exec(rest);
    if (lm) { prefix += lm[0].length; rest = rest.slice(lm[0].length); }

    const clean = cleanInline(rest);
    if (!clean.text.trim()) { flush(); continue; }
    if (blockChars.length) {
      blockChars.push(' ');
      blockMap.push(lineStarts[ln] - 1);
    }
    for (let k = 0; k < clean.text.length; k++) {
      blockChars.push(clean.text[k]);
      blockMap.push(lineStarts[ln] + leadingWs + prefix + clean.map[k]);
    }
  }
  flush();

  const out = [];
  for (const s of rawSentences) {
    const text = s.text.trim();
    const letters = (text.replace(/[^\p{L}\p{N}]/gu, '') || '').length;
    if (letters < minLength || !/[A-Za-z\u4e00-\u9fff]/.test(text)) continue;
    out.push({ index: out.length, text, start: s.start, end: s.end });
  }
  return out;
}

function computeLineStarts(raw) {
  const starts = [];
  let acc = 0;
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    starts.push(acc);
    acc += line.length + 1;
  }
  return starts;
}

// ---------- Legacy parser: only used for migrating saved progress ----------
function findLinkCloseLegacy(s, start) {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '[') depth++;
    else if (s[i] === ']') {
      depth--;
      if (depth === 0) {
        const labelEnd = i;
        if (s[i + 1] === '(') {
          const close = s.indexOf(')', i + 2);
          if (close > -1) return { labelEnd, end: close + 1 };
        }
        return { labelEnd, end: i + 1 };
      }
    }
  }
  return null;
}

// Strip inline Markdown while keeping each visible character's absolute source offset
function cleanInlineLegacy(s) {
  const chars = [];
  const map = [];
  const push = (str, from) => {
    for (let k = 0; k < str.length; k++) {
      chars.push(str[k]);
      map.push(from + k);
    }
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '!' && s[i + 1] === '[') {
      const e = findLinkCloseLegacy(s, i + 2);
      if (e) { i = e.end; continue; }
    }
    if (c === '[') {
      const e = findLinkCloseLegacy(s, i + 1);
      if (e) { push(s.slice(i + 1, e.labelEnd), i + 1); i = e.end; continue; }
    }
    if (c === '$' && s[i + 1] && s[i + 1] !== '$') {
      const j = s.indexOf('$', i + 1);
      if (j > i + 1) { push(s.slice(i + 1, j), i + 1); i = j + 1; continue; }
    }
    if ((c === '=' && s[i + 1] === '=') ||
        (c === '*' && s[i + 1] === '*') ||
        (c === '_' && s[i + 1] === '_') ||
        (c === '~' && s[i + 1] === '~')) { i += 2; continue; }
    if (c === '`' || c === '*' || c === '_' || c === '~' || c === '^') { i++; continue; }
    if (c === '<') {
      const m = /^<[^>]+>/.exec(s.slice(i));
      if (m) { i += m[0].length; continue; }
    }
    push(c, i);
    i++;
  }
  return { text: chars.join(''), map };
}

// Split a continuous block into sentences with absolute offsets
function splitBlockLegacy(text, map) {
  const work = text.split('');
  const masked = new Array(text.length).fill(false);
  const markDot = (idx) => { if (idx >= 0 && idx < masked.length) masked[idx] = true; };
  let m;

  // Ellipses: replace all but the final dot with placeholders to avoid false splits
  const ellipsis = /\.\.\.+/g;
  while ((m = ellipsis.exec(text))) {
    for (let k = m.index; k < m.index + m[0].length - 1; k++) work[k] = '\u0002';
  }
  // Dots after common abbreviations, decimals and single-letter initials are not split points
  const abbr = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|Hon|Rev|e\.g|i\.e|etc|et al|viz|vs|cf|s\.t|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Mon|Tue|Wed|Thu|Fri|Sat|Sun|Fig|Eq|No|p|pp|vol|sec|ch|U\.S|U\.K|N\.Y|a\.m|p\.m)\./gi;
  while ((m = abbr.exec(text))) markDot(m.index + m[0].length - 1);
  const decimal = /\d\.\d/g;
  while ((m = decimal.exec(text))) markDot(m.index + 1);
  const initial = /(?:^|\s)([A-Za-z])\./g;
  while ((m = initial.exec(text))) markDot(m.index + m[0].length - 1);

  const w = work.join('');
  const bounds = [];
  let start = 0;
  const commit = (end) => {
    if (end > start) bounds.push([start, end]);
    start = end;
  };
  for (let i = 0; i < w.length; i++) {
    if (masked[i] || !/[.!?。！？]/.test(w[i])) continue;
    let j = i + 1;
    while (j < w.length && /["'”’)\]】》]/.test(w[j])) j++;
    if (j >= w.length) continue;
    if (/\s/.test(w[j])) {
      let k = j;
      while (k < w.length && /\s/.test(w[k])) k++;
      if (k < w.length && /[A-Z\u4e00-\u9fff“"']/.test(w[k])) commit(i + 1);
    } else if (/[。！？]/.test(w[i]) && /[\u4e00-\u9fff“"']/.test(w[j])) {
      commit(i + 1);
    }
  }
  if (start < w.length) commit(w.length);

  return bounds.map(([s, e]) => {
    let a = s, b = e;
    while (a < b && /\s/.test(w[a])) a++;
    while (b > a && /\s/.test(w[b - 1])) b--;
    if (b <= a || map[a] === undefined || map[b - 1] === undefined) return null;
    return {
      text: w.slice(a, b).replace(/\u0002/g, '.'),
      start: map[a],
      end: map[b - 1] + 1,
    };
  }).filter(Boolean);
}

function parseSentencesLegacy(raw, minLength) {
  const src = raw.replace(/\r\n/g, '\n');
  const masked = maskPreservingNewlines(src, [
    /^---\n[\s\S]*?\n---\n/,
    /```[\s\S]*?```/g,
    /~~~[\s\S]*?~~~/g,
    /<!--[\s\S]*?-->/g,
    /%%[\s\S]*?%%/g,
    /\$\$[\s\S]*?\$\$/g,
  ]);
  const lines = masked.split('\n');
  const lineStarts = [];
  let acc = 0;
  for (const line of lines) { lineStarts.push(acc); acc += line.length + 1; }

  const rawSentences = [];
  let blockChars = [];
  let blockMap = [];
  const flush = () => {
    if (blockChars.length) {
      rawSentences.push(...splitBlockLegacy(blockChars.join(''), blockMap));
      blockChars = [];
      blockMap = [];
    }
  };

  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln];
    const t = line.trim();
    const skip = !t ||
      /^#{1,6}\s/.test(t) ||
      /^[-*]{3,}$/.test(t) ||
      /^\|/.test(t) ||
      /^https?:\/\//.test(t) ||
      (t.includes(' · ') && /\b(19|20)\d{2}\b/.test(t)) ||
      /^!\[[^\]]*\]\([^)]*\)\s*$/.test(t) ||
      (/^\*[^*]+\*\s*$/.test(t) && t.length < 240) ||
      /^\[\^[^\]]+\]:/.test(t);
    if (skip) { flush(); continue; }

    const trimmedLeft = line.replace(/^\s+/, '');
    const leadingWs = line.length - trimmedLeft.length;
    let rest = trimmedLeft;
    let prefix = 0;
    for (;;) {
      const q = /^>\s?/.exec(rest);
      if (!q) break;
      prefix += q[0].length;
      rest = rest.slice(q[0].length);
    }
    const lm = /^(?:[-*+]\s+|\d+[.)]\s+)/.exec(rest);
    if (lm) { prefix += lm[0].length; rest = rest.slice(lm[0].length); }

    const clean = cleanInlineLegacy(rest);
    if (!clean.text.trim()) { flush(); continue; }
    if (blockChars.length) {
      blockChars.push(' ');
      blockMap.push(lineStarts[ln] - 1);
    }
    for (let k = 0; k < clean.text.length; k++) {
      blockChars.push(clean.text[k]);
      blockMap.push(lineStarts[ln] + leadingWs + prefix + clean.map[k]);
    }
  }
  flush();

  const out = [];
  for (const s of rawSentences) {
    const text = s.text.trim();
    const letters = (text.replace(/[^\p{L}\p{N}]/gu, '') || '').length;
    if (letters < minLength || !/[A-Za-z\u4e00-\u9fff]/.test(text)) continue;
    out.push({ index: out.length, text, start: s.start, end: s.end });
  }
  return out;
}


function sha(s) {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);
}

function detectVoice(text, settings) {
  if (settings.forceVoice) return settings.forceVoice;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjk > text.length * 0.25) return settings.voiceZh;
  if (/[äöüßÄÖÜ]/.test(text) || /\b(der|die|das|und|ist|nicht|ein|eine|wir|sie|mit|für|auf|des|dem|den|sich)\b/i.test(text)) {
    return settings.voiceDe;
  }
  return settings.voiceEn;
}

function langLabel(text) {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjk > text.length * 0.25) return 'ZH';
  if (/[äöüßÄÖÜ]/.test(text)) return 'DE';
  return 'EN';
}

/* ------------------------------------------------------------------ */
/* Main plugin                                                         */
/* ------------------------------------------------------------------ */

class LexDictatePlugin extends Plugin {
  async onload() {
    await this.loadDataAll();

    this.view = null;
    this.sentences = [];
    this.currentIndex = 0;
    this.currentFile = null;
    this.lineStarts = [];
    this.reveal = {
      source: { pinned: false, peeking: false, timer: null },
      translation: { pinned: false, peeking: false, timer: null },
    };
    this.audio = null;
    this.audioUrl = null;
    this.playToken = 0;
    this.cursorSentence = null;
    this.audioJobs = new Map();
    this.transJobs = new Set();

    this.ribbonIcon = this.addRibbonIcon('headphones', 'LexDictate: show / hide sidebar', () => {
      this.toggle();
    });
    this.ribbonIcon.toggleClass('sd-ribbon-active', this.settings.enabled);

    this.addCommand({
      id: 'toggle',
      name: 'LexDictate: show / hide sidebar',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'D' }],
      callback: () => this.toggle(),
    });
    this.addCommand({
      id: 'next', name: 'LexDictate: go to next segment',
      callback: () => { if (this.settings.enabled) this.setCurrent(this.currentIndex + 1); },
    });
    this.addCommand({
      id: 'prev', name: 'LexDictate: go to previous segment',
      callback: () => { if (this.settings.enabled) this.setCurrent(this.currentIndex - 1); },
    });
    this.addCommand({
      id: 'play', name: 'LexDictate: play / stop current segment',
      callback: () => { if (this.settings.enabled) this.audio ? this.stopAudio() : this.playCurrent(); },
    });
    this.addCommand({
      id: 'reveal', name: 'LexDictate: pin / restore text mask',
      callback: () => {
        if (!this.settings.enabled) return;
        const anyPinned = Object.values(this.reveal).some((st) => st.pinned);
        for (const st of Object.values(this.reveal)) {
          st.pinned = !anyPinned;
          st.peeking = false;
          clearTimeout(st.timer);
        }
        this.view?.applyReveal('source');
        this.view?.applyReveal('translation');
      },
    });
    this.addCommand({
      id: 'goto-cursor', name: 'LexDictate: go to cursor segment',
      callback: () => { if (this.settings.enabled) this.goToCursor(); },
    });

    this.registerView(VIEW_TYPE, (leaf) => new LexDictateView(leaf, this));
    this.addSettingTab(new LexDictateSettingTab(this.app, this));

    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      if (this.settings.enabled) this.refreshActiveFile(file);
    }));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
      if (this.settings.enabled) this.refreshActiveFile();
    }));
    this.registerDomEvent(document, 'mouseup', () => this.onCursorActivity());
    this.registerDomEvent(document, 'keyup', () => this.onCursorActivity());

    this.app.workspace.onLayoutReady(() => {
      if (this.settings.enabled) {
        this.openPanel();
        this.refreshActiveFile();
      }
    });
  }

  onunload() {
    this.stopAudio();
    this.resetReveal();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.detach();
    if (this.ribbonIcon) this.ribbonIcon.remove();
  }

  async loadDataAll() {
    let stored = (await this.loadData()) || {};
    // On first launch, import settings and progress from the previous plugin ID.
    if (!stored.settings && !stored.progress && !stored.translations) {
      try {
        const legacy = `${this.app.vault.configDir}/plugins/sentence-dictation/data.json`;
        if (await this.app.vault.adapter.exists(legacy)) {
          stored = JSON.parse(await this.app.vault.adapter.read(legacy));
          await this.saveData(stored);
        }
      } catch (e) { /* Continue with empty data if the import fails */ }
    }
    this.settings = Object.assign({}, DEFAULT_SETTINGS, stored.settings || {});
    this.data = {
      settings: this.settings,
      progress: stored.progress || {},
      translations: stored.translations || {},
    };
  }

  async saveDataAll() {
    this.data.settings = this.settings;
    await this.saveData(this.data);
  }

  async toggle() {
    this.settings.enabled = !this.settings.enabled;
    await this.saveDataAll();
    this.ribbonIcon.toggleClass('sd-ribbon-active', this.settings.enabled);
    if (this.settings.enabled) {
      await this.openPanel();
      await this.refreshActiveFile(null, true);
      new Notice('LexDictate enabled - press Ctrl+Shift+D to hide');
    } else {
      this.stopAudio();
      this.resetReveal();
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.detach();
      new Notice('LexDictate disabled');
    }
  }

  resetReveal() {
    for (const st of Object.values(this.reveal || {})) {
      clearTimeout(st.timer);
      st.pinned = false;
      st.peeking = false;
    }
  }

  revealKinds(kind) {
    return this.settings.linkReveal ? ['source', 'translation'] : [kind];
  }

  async openPanel() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  async refreshActiveFile(file = null, force = false) {
    if (!this.settings.enabled) return;
    let target = file;
    if (!(target instanceof TFile) || target.extension !== 'md') {
      target = this.app.workspace.getActiveFile();
    }
    if (!(target instanceof TFile) || target.extension !== 'md') return;
    if (!force && this.currentFile && this.currentFile.path === target.path) return;

    this.stopAudio();
    this.currentFile = target;
    const raw = await this.app.vault.read(target);
    this.lineStarts = computeLineStarts(raw);
    this.sentences = parseSentences(raw, this.settings.minSentenceLength);
    const rec = this.data.progress[target.path];
    let idx = rec && Number.isInteger(rec.index) ? rec.index : 0;
    // Progress migration: relocate records that only stored an index using text/offset anchors
    if (rec && Number.isInteger(rec.index) && !rec.anchor) {
      const oldSentences = parseSentencesLegacy(raw, this.settings.minSentenceLength);
      const oldSentence = oldSentences[rec.index];
      if (oldSentence) {
        let migrated = this.sentences.findIndex(s => s.text === oldSentence.text);
        if (migrated < 0) {
          migrated = this.sentences.findIndex(s => s.start >= oldSentence.start);
          if (migrated < 0) migrated = Math.max(this.sentences.length - 1, 0);
        }
        if (migrated !== rec.index) {
          rec.migratedFrom = rec.index;
          rec.index = migrated;
        }
        rec.anchor = sha(oldSentence.text);
        idx = migrated;
        await this.saveDataAll();
      }
    } else if (rec && rec.anchor) {
      const anchorIdx = this.sentences.findIndex(s => sha(s.text) === rec.anchor);
      if (anchorIdx >= 0) {
        idx = anchorIdx;
        if (rec.index !== anchorIdx) { rec.index = anchorIdx; await this.saveDataAll(); }
      }
    }
    idx = Math.min(Math.max(idx, 0), Math.max(this.sentences.length - 1, 0));
    this.setCurrent(idx, { silent: true });
    this.view?.render();
    this.ensureTranslation(this.currentIndex);
    if (rec && rec.index > 0) {
      new Notice(`Resumed "${target.basename}" at segment ${rec.index + 1}`);
    }
  }

  setCurrent(index, opts = {}) {
    if (!this.sentences.length) {
      this.currentIndex = 0;
      this.view?.render();
      return;
    }
    const next = Math.min(Math.max(index, 0), this.sentences.length - 1);
    if (next === this.currentIndex && !opts.force) {
      if (opts.autoPlay) this.playCurrent();
      this.ensureTranslation(next);
      return;
    }
    this.stopAudio();
    this.currentIndex = next;
    // Key behavior: switching segments clears every reveal state
    this.resetReveal();
    this.view?.renderCard();
    this.view?.updateSelection();
    this.view?.updateCursorInfo();
    if (!opts.byCursor && !opts.silent) this.saveProgress();
    if (opts.autoPlay) this.playCurrent();
    this.ensureTranslation(next);
  }

  async saveProgress() {
    if (!this.currentFile) return;
    this.data.progress[this.currentFile.path] = {
      index: this.currentIndex,
      anchor: sha((this.sentences[this.currentIndex] || {}).text || ''),
      at: Date.now(),
    };
    await this.saveDataAll();
  }

  getTranslationKey(index) {
    if (!this.currentFile) return '';
    const s = this.sentences[index];
    if (!s) return '';
    return sha(`${this.currentFile.path}|${index}|${s.text}`);
  }

  getTranslation(index) {
    return this.data.translations[this.getTranslationKey(index)] || '';
  }

  async ensureTranslation(index) {
    const sent = this.sentences[index];
    if (!sent || !this.currentFile) return;
    const key = this.getTranslationKey(index);
    if (this.data.translations[key]) return;
    if (this.transJobs.has(key)) return;
    this.transJobs.add(key);
    this.view?.setTranslation('', key, true);
    try {
      let text = await this.readExerciseCache(index);
      if (!text) text = await this.deepSeekTranslate(sent.text);
      this.data.translations[key] = text;
      await this.saveDataAll();
      if (this.getTranslationKey(this.currentIndex) === key) {
        this.view?.setTranslation(text, key, false);
      }
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (this.getTranslationKey(this.currentIndex) === key) {
        this.view?.setTranslation(`Translation failed: ${msg}`, key, false, true);
      }
    } finally {
      this.transJobs.delete(key);
    }
  }

  async readExerciseCache(index) {
    if (!this.currentFile || !this.app.vault.adapter.basePath) return '';
    const base = this.app.vault.adapter.basePath;
    const id = `${this.currentFile.path}-sentence-${index}`;
    const candidates = [
      path.join(base, '.ai-cache', `${encodeURIComponent(id)}.json`),
      path.join(base, '.ai-cache', `${id}.json`),
    ];
    for (const p of candidates) {
      try {
        const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
        const feedback = typeof obj.feedback === 'string' ? obj.feedback : '';
        const m = feedback.match(/1\.\s*(?:\u6807\u51c6\u8bd1\u6587|Standard translation)[\uff1a:]\s*([\s\S]*?)(?=2\.\s*(?:\u8bc4\u5206|Score))/);
        if (m && m[1].trim()) return m[1].trim();
        if (typeof obj.translation === 'string' && obj.translation.trim()) return obj.translation.trim();
      } catch (e) { /* Try the next candidate */ }
    }
    return '';
  }

  async deepSeekTranslate(text) {
    if (!this.settings.apiKey) throw new Error('DeepSeek API key is not configured');
    const res = await requestUrl({
      url: this.settings.apiUrl,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.settings.apiKey}`,
      },
      body: JSON.stringify({
        model: this.settings.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: 'You are a rigorous translator. Translate the English or German sentence into natural, accurate Simplified Chinese. Output only the translation: no explanation, no quotation marks, no source text.' },
          { role: 'user', content: text },
        ],
      }),
      throw: false,
      timeout: this.settings.translateTimeoutMs,
    });
    if (res.status !== 200) {
      throw new Error(`API ${res.status}: ${JSON.stringify(res.json || res.text).slice(0, 160)}`);
    }
    let out = res.json?.choices?.[0]?.message?.content || '';
    out = out.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim();
    if (!out) throw new Error('API returned an empty translation');
    return out;
  }

  cacheDirAbs() {
    const base = this.app.vault.adapter.basePath || '';
    return path.join(base, this.settings.cacheDir);
  }

  async ensureAudio(text) {
    const voice = detectVoice(text, this.settings);
    const rateArg = `--rate=${this.settings.rate >= 0 ? '+' : ''}${this.settings.rate}%`;
    const key = sha(`${voice}|${rateArg}|${text}`);
    const dir = this.cacheDirAbs();
    const audioDir = path.join(dir, 'audio');
    const file = path.join(audioDir, `${key}.mp3`);
    if (fs.existsSync(file) && fs.statSync(file).size > 1024) return file;
    // Reuse cached audio from the previous directory to avoid regenerating everything.
    try {
      const legacyFile = path.join(this.app.vault.adapter.basePath || '', '.ai-cache',
        'sentence-dictation', 'audio', `${key}.mp3`);
      if (fs.existsSync(legacyFile) && fs.statSync(legacyFile).size > 1024) {
        fs.mkdirSync(audioDir, { recursive: true });
        fs.copyFileSync(legacyFile, file);
        return file;
      }
    } catch (e) { /* Ignore unavailable legacy cache */ }
    if (this.audioJobs.has(key)) return this.audioJobs.get(key);

    const job = new Promise((resolve, reject) => {
      fs.mkdirSync(audioDir, { recursive: true });
      const args = [
        '-m', 'edge_tts',
        `--voice=${voice}`,
        `--text=${text}`,
        `--write-media=${file}`,
        rateArg,
      ];
      execFile(this.settings.pythonPath, args, {
        timeout: 60000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      }, (err, _stdout, stderr) => {
        if (err) {
          try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (e) { /* ignore */ }
          reject(new Error((stderr || err.message || 'edge-tts failed').slice(0, 240)));
          return;
        }
        if (!fs.existsSync(file) || fs.statSync(file).size < 1024) {
          reject(new Error('edge-tts did not produce a valid audio file'));
          return;
        }
        resolve(file);
      });
    });
    this.audioJobs.set(key, job);
    try {
      return await job;
    } finally {
      this.audioJobs.delete(key);
    }
  }

  stopAudio() {
    this.playToken++;
    if (this.audio) {
      try {
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
      } catch (e) { /* ignore */ }
      this.audio = null;
    }
    if (this.audioUrl) {
      try { URL.revokeObjectURL(this.audioUrl); } catch (e) { /* ignore */ }
      this.audioUrl = null;
    }
    this.view?.updatePlayIcon(false);
  }

  async playCurrent() {
    const sent = this.sentences[this.currentIndex];
    if (!sent) return;
    this.stopAudio();
    const token = this.playToken;
    this.view?.updatePlayIcon(true, 'Generating');
    try {
      const file = await this.ensureAudio(sent.text);
      if (token !== this.playToken) return;
      const buf = fs.readFileSync(file);
      const url = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
      const audio = new Audio(url);
      this.audio = audio;
      this.audioUrl = url;
      audio.onended = () => {
        if (token !== this.playToken) return;
        this.stopAudio();
        if (this.settings.autoPlay && this.currentIndex < this.sentences.length - 1) {
          this.setCurrent(this.currentIndex + 1, { autoPlay: true });
        }
      };
      audio.onerror = () => {
        if (token !== this.playToken) return;
        this.stopAudio();
        new Notice('Audio playback failed');
      };
      await audio.play();
      this.view?.updatePlayIcon(true);
    } catch (e) {
      if (token !== this.playToken) return;
      this.view?.updatePlayIcon(false);
      new Notice(`Audio generation failed: ${e && e.message ? e.message : e}`);
    }
  }

  onCursorActivity() {
    if (!this.settings.enabled || !this.currentFile || !this.view) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.file || view.file.path !== this.currentFile.path) return;
    const editor = view.editor;
    const cursor = editor.getCursor('head');
    const lineStart = this.lineStarts[cursor.line];
    if (lineStart === undefined) return;
    const offset = lineStart + cursor.ch;
    const found = this.sentences.find((s) => offset >= s.start && offset <= s.end) || null;
    this.cursorSentence = found;
    this.view.updateCursorInfo();
    if (found && this.settings.followCursor && found.index !== this.currentIndex) {
      this.setCurrent(found.index, { byCursor: true });
    }
  }

  goToCursor() {
    if (!this.cursorSentence) {
      new Notice('The cursor is not on a readable sentence');
      return;
    }
    this.setCurrent(this.cursorSentence.index, { byCursor: true });
  }

  readSelection() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const text = view?.editor?.getSelection()?.trim();
    if (!text) {
      new Notice('Select some text in the note first');
      return;
    }
    this.playCustomText(text);
  }

  async playCustomText(text) {
    this.stopAudio();
    const token = this.playToken;
    this.view?.updatePlayIcon(true, 'Generating');
    try {
      const file = await this.ensureAudio(text);
      if (token !== this.playToken) return;
      const buf = fs.readFileSync(file);
      const url = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
      const audio = new Audio(url);
      this.audio = audio;
      this.audioUrl = url;
      audio.onended = () => { if (token === this.playToken) { this.stopAudio(); new Notice('Finished reading the selected text'); } };
      await audio.play();
      new Notice('Reading the selection (progress is not recorded)');
    } catch (e) {
      if (token === this.playToken) {
        this.view?.updatePlayIcon(false);
        new Notice(`Reading failed: ${e && e.message ? e.message : e}`);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Sidebar view                                                        */
/* ------------------------------------------------------------------ */

function makeEl(tag, cls, parent) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (parent) parent.appendChild(el);
  return el;
}

class LexDictateView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.translationKey = null;
    this.lastTranslation = '';
    this.cards = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'LexDictate'; }
  getIcon() { return 'headphones'; }

  async onOpen() {
    this.contentEl.addClass('sd-view');
    this.plugin.view = this;
    this.render();
  }

  async onClose() {
    if (this.plugin.view === this) this.plugin.view = null;
  }

  render() {
    const root = this.contentEl;
    root.empty();
    const p = this.plugin;

    const header = makeEl('header', 'sd-header', root);
    const top = makeEl('div', 'sd-header-top', header);
    const titleWrap = makeEl('div', 'sd-title-wrap', top);
    const eyebrow = makeEl('div', 'sd-eyebrow', titleWrap);
    eyebrow.textContent = 'DICTATION WORKSPACE';
    const title = makeEl('div', 'sd-title', titleWrap);
    title.textContent = p.currentFile ? p.currentFile.basename : 'No note loaded';
    const count = makeEl('div', 'sd-counter', top);
    this.countEl = count;
    const track = makeEl('div', 'sd-track', header);
    this.progressFill = makeEl('div', 'sd-track-fill', track);
    const sub = makeEl('div', 'sd-header-sub', header);
    sub.textContent = 'Sentence dictation - masked practice';
    this.updateProgress();

    if (!p.sentences.length) {
      const empty = makeEl('div', 'sd-no-sentences', root);
      empty.textContent = 'No dictation segments were found in this note.\nOpen a Markdown note with body text.';
      return;
    }

    const transport = makeEl('div', 'sd-transport', root);
    const mkBtn = (icon, label, cls, fn) => {
      const b = makeEl('button', `sd-icon-btn ${cls || ''}`, transport);
      setIcon(b, icon);
      b.title = label;
      b.setAttribute('aria-label', label);
      b.onclick = fn;
      return b;
    };
    mkBtn('skip-back', 'Previous segment', '', () => p.setCurrent(p.currentIndex - 1));
    this.playBtn = mkBtn('play', 'Play current segment', 'sd-btn-primary', () => {
      if (p.audio) p.stopAudio(); else p.playCurrent();
    });
    mkBtn('skip-forward', 'Next segment', '', () => p.setCurrent(p.currentIndex + 1));
    mkBtn('rotate-ccw', 'Replay current segment', '', () => p.playCurrent());
    const autoBtn = mkBtn('repeat', 'Continuous playback', '', () => {
      p.settings.autoPlay = !p.settings.autoPlay;
      p.saveDataAll();
      autoBtn.toggleClass('is-active', p.settings.autoPlay);
    });
    autoBtn.toggleClass('is-active', p.settings.autoPlay);
    const linkBtn = mkBtn('link', 'Linked reveal', '', () => {
      p.settings.linkReveal = !p.settings.linkReveal;
      p.saveDataAll();
      linkBtn.toggleClass('is-active', p.settings.linkReveal);
    });
    linkBtn.toggleClass('is-active', p.settings.linkReveal);

    const options = makeEl('div', 'sd-options', root);
    const voiceLabel = makeEl('span', 'sd-option-label', options);
    voiceLabel.textContent = 'Voice';
    const voiceSelect = makeEl('select', 'sd-select', options);
    const voices = [
      ['', 'Auto-detect language'],
      [p.settings.voiceEn, `English - ${p.settings.voiceEn}`],
      [p.settings.voiceDe, `German - ${p.settings.voiceDe}`],
      [p.settings.voiceZh, `Chinese - ${p.settings.voiceZh}`],
    ];
    for (const [value, label] of voices) {
      const o = makeEl('option', '', voiceSelect);
      o.value = value;
      o.textContent = label;
    }
    voiceSelect.value = p.settings.forceVoice || '';
    voiceSelect.onchange = () => {
      p.settings.forceVoice = voiceSelect.value;
      p.saveDataAll();
      new Notice('Voice settings updated; effective from the next segment');
    };

    const rateLabel = makeEl('span', 'sd-option-label', options);
    rateLabel.textContent = 'Rate';
    const rate = makeEl('input', 'sd-range', options);
    rate.type = 'range';
    rate.min = '-30'; rate.max = '40'; rate.step = '5';
    rate.value = String(p.settings.rate);
    this.rateValue = makeEl('span', 'sd-option-value', options);
    this.rateValue.textContent = `${p.settings.rate}%`;
    rate.oninput = () => {
      p.settings.rate = Number(rate.value);
      this.rateValue.textContent = `${p.settings.rate}%`;
      p.saveDataAll();
    };

    this.cards = {
      source: this.buildCard(root, 'source', 'SOURCE', 'sd-card-source'),
      translation: this.buildCard(root, 'translation', 'TRANSLATION', 'sd-card-translation'),
    };

    this.metaEl = makeEl('div', 'sd-meta', root);
    this.renderCard();

    const cursorBox = makeEl('div', 'sd-section', root);
    const ct = makeEl('div', 'sd-section-title', cursorBox);
    ct.textContent = 'Cursor navigation';
    this.cursorLine = makeEl('div', 'sd-cursor-line', cursorBox);
    this.updateCursorInfo();
    const cursorBtns = makeEl('div', 'sd-actions', cursorBox);
    const mkTextBtn = (label, fn, active) => {
      const b = makeEl('button', 'sd-text-btn', cursorBtns);
      b.textContent = label;
      b.onclick = fn;
      if (active !== undefined) b.toggleClass('is-active', active);
      return b;
    };
    mkTextBtn('Locate cursor segment', () => p.goToCursor());
    mkTextBtn('Read selection', () => p.readSelection());
    const followBtn = mkTextBtn('Follow cursor', () => {
      p.settings.followCursor = !p.settings.followCursor;
      p.saveDataAll();
      followBtn.toggleClass('is-active', p.settings.followCursor);
    }, p.settings.followCursor);

    const details = makeEl('details', 'sd-index', root);
    const summary = makeEl('summary', '', details);
    summary.textContent = `Segment index (${p.sentences.length}) - click to jump`;
    this.listEl = makeEl('div', 'sd-index-list', details);
    this.renderList();

    const resetBtn = makeEl('button', 'sd-text-btn sd-reset', root);
    resetBtn.textContent = 'Reset progress for this note';
    resetBtn.onclick = async () => {
      delete p.data.progress[p.currentFile.path];
      await p.saveDataAll();
      p.setCurrent(0, { force: true, byCursor: true });
      new Notice('Progress reset for this note');
    };
  }

  buildCard(parent, kind, label, cls) {
    const card = makeEl('section', `sd-card ${cls}`, parent);
    const head = makeEl('div', 'sd-card-head', card);
    const tag = makeEl('span', 'sd-card-tag', head);
    tag.textContent = label;
    const status = makeEl('span', 'sd-card-status', head);
    status.textContent = '—';
    const text = makeEl('div', 'sd-card-text sd-masked', card);
    const foot = makeEl('div', 'sd-card-foot', card);
    const dot = makeEl('span', 'sd-state-dot', foot);
    const hint = makeEl('span', 'sd-card-hint', foot);
    hint.textContent = 'Hover to preview - click to pin';
    const refs = { card, status, text, dot, hint };
    card.onmouseenter = () => this.onCardEnter(kind);
    card.onmouseleave = () => this.onCardLeave(kind);
    card.onclick = (ev) => {
      if (ev.target.closest('button, select, input, a')) return;
      this.onCardClick(kind);
    };
    return refs;
  }

  onCardEnter(kind) {
    const p = this.plugin;
    for (const k of p.revealKinds(kind)) {
      const st = p.reveal[k];
      clearTimeout(st.timer);
      st.peeking = true;
      this.applyReveal(k);
      st.timer = setTimeout(() => {
        if (!st.pinned) { st.peeking = false; this.applyReveal(k); }
      }, p.settings.hoverPeekMs);
    }
  }

  onCardLeave(kind) {
    const p = this.plugin;
    for (const k of p.revealKinds(kind)) {
      const st = p.reveal[k];
      clearTimeout(st.timer);
      st.peeking = false;
      this.applyReveal(k);
    }
  }

  onCardClick(kind) {
    const p = this.plugin;
    for (const k of p.revealKinds(kind)) {
      const st = p.reveal[k];
      st.pinned = !st.pinned;
      st.peeking = false;
      clearTimeout(st.timer);
      this.applyReveal(k);
    }
  }

  renderCard() {
    if (!this.cards) return;
    const p = this.plugin;
    const sent = p.sentences[p.currentIndex];
    if (!sent) return;
    this.translationKey = p.getTranslationKey(p.currentIndex);
    const cached = p.getTranslation(p.currentIndex);
    this.lastTranslation = cached;

    this.cards.source.text.textContent = sent.text;
    this.cards.source.status.textContent = `${langLabel(sent.text)} · SEGMENT ${String(p.currentIndex + 1).padStart(2, '0')}`;
    this.cards.translation.text.textContent = cached || 'Loading translation...';
    this.cards.translation.text.classList.toggle('sd-empty', !cached);
    this.cards.translation.status.textContent = cached ? 'READY' : 'LOADING';

    for (const kind of ['source', 'translation']) this.applyReveal(kind);
    if (this.metaEl) {
      const voice = detectVoice(sent.text, p.settings);
      this.metaEl.textContent = `Voice ${p.settings.forceVoice || voice} | Rate ${p.settings.rate}% | Audio ${p.settings.cacheDir}/audio`;
    }
    this.countEl.textContent = `${p.currentIndex + 1} / ${p.sentences.length}`;
    this.updateProgress();
    this.updateSelection();
  }

  applyReveal(kind) {
    const refs = this.cards && this.cards[kind];
    if (!refs) return;
    const st = this.plugin.reveal[kind];
    const revealed = st.pinned || st.peeking;
    refs.text.classList.toggle('sd-revealed', revealed);
    refs.text.classList.toggle('sd-masked', !revealed);
    refs.card.classList.toggle('is-locked', st.pinned);
    refs.dot.classList.toggle('is-on', revealed);
    refs.hint.textContent = st.pinned ? 'Pinned - click again to restore mask' : 'Hover to preview - click to pin';
  }

  setTranslation(text, key, loading, failed) {
    if (key !== this.translationKey || !this.cards) return;
    this.lastTranslation = text;
    const refs = this.cards.translation;
    refs.text.textContent = text || (loading ? 'Loading translation...' : 'No translation available');
    refs.text.classList.toggle('sd-empty', !text || failed);
    refs.status.textContent = failed ? 'ERROR' : text ? 'READY' : 'N/A';
  }

  updateProgress() {
    if (!this.progressFill) return;
    const p = this.plugin;
    const pct = p.sentences.length > 1 ? (p.currentIndex / (p.sentences.length - 1)) * 100 : 0;
    this.progressFill.style.width = `${pct}%`;
  }

  updateSelection() {
    if (!this.listEl) return;
    const items = this.listEl.querySelectorAll('.sd-index-item');
    items.forEach((el, i) => el.toggleClass('is-current', i === this.plugin.currentIndex));
    const current = items[this.plugin.currentIndex];
    if (current) current.scrollIntoView({ block: 'nearest' });
  }

  updateCursorInfo() {
    if (!this.cursorLine) return;
    const s = this.plugin.cursorSentence;
    this.cursorLine.empty();
    if (!s) {
      this.cursorLine.textContent = 'Place the editor cursor on a sentence to locate or read it.';
      return;
    }
    const b = makeEl('b', '', this.cursorLine);
    b.textContent = `Segment ${s.index + 1} - `;
    // Show the full cursor-matched segment without truncation
    this.cursorLine.appendChild(document.createTextNode(s.text));
    this.cursorLine.setAttribute('title', `Segment ${s.index + 1} full text: ${s.text}`);
  }

  updatePlayIcon(playing, text) {
    if (!this.playBtn) return;
    setIcon(this.playBtn, playing ? 'pause' : 'play');
    const label = text || (playing ? 'Pause playback' : 'Play current segment');
    this.playBtn.title = label;
    this.playBtn.setAttribute('aria-label', label);
  }

  renderList() {
    if (!this.listEl) return;
    this.listEl.empty();
    this.plugin.sentences.forEach((s, i) => {
      const item = makeEl('button', 'sd-index-item', this.listEl);
      const n = makeEl('span', 'sd-index-num', item);
      n.textContent = String(i + 1).padStart(2, '0');
      const t = makeEl('span', 'sd-index-text', item);
      t.textContent = s.text;
      item.onclick = () => this.plugin.setCurrent(i);
    });
    this.updateSelection();
  }
}

/* Settings tab                                                        */
/* ------------------------------------------------------------------ */

class LexDictateSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const p = this.plugin;
    const s = p.settings;
    containerEl.empty();

    new Setting(containerEl).setName('Enabled').setDesc('Show the LexDictate sidebar when enabled; hide it completely when disabled. Shortcut: Ctrl+Shift+D.')
      .addToggle(t => t.setValue(s.enabled).onChange(async v => { s.enabled = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('TTS interpreter path').setDesc('Python interpreter with edge-tts installed (command or absolute path). Use python on Windows and python3 on macOS/Linux.')
      .addText(t => t.setPlaceholder('python.exe').setValue(s.pythonPath).onChange(async v => { s.pythonPath = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('English voice').addText(t => t.setValue(s.voiceEn).onChange(async v => { s.voiceEn = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('German voice').addText(t => t.setValue(s.voiceDe).onChange(async v => { s.voiceDe = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('Chinese voice').addText(t => t.setValue(s.voiceZh).onChange(async v => { s.voiceZh = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('Force voice').setDesc('Leave blank to auto-select English, German or Chinese by segment. A value overrides every segment.')
      .addText(t => t.setPlaceholder('Blank = auto').setValue(s.forceVoice).onChange(async v => { s.forceVoice = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('Speech rate (%)').setDesc('Range -30 to +40; negative values slow speech down for dictation practice.')
      .addSlider(sl => sl.setLimits(-30, 40, 5).setValue(s.rate).setDynamicTooltip().onChange(async v => { s.rate = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('Hover preview duration (ms)').setDesc('How long the mask stays lifted after a hover.')
      .addSlider(sl => sl.setLimits(600, 8000, 200).setValue(s.hoverPeekMs).setDynamicTooltip().onChange(async v => { s.hoverPeekMs = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('Continuous playback').setDesc('Automatically advance to the next segment after playback.')
      .addToggle(t => t.setValue(s.autoPlay).onChange(async v => { s.autoPlay = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('Follow editor cursor').setDesc('Switch to the segment under the editor cursor without changing saved progress.')
      .addToggle(t => t.setValue(s.followCursor).onChange(async v => { s.followCursor = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('Linked reveal').setDesc('When enabled, hovering or pinning either card affects both cards.')
      .addToggle(t => t.setValue(s.linkReveal).onChange(async v => { s.linkReveal = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('Minimum segment length').setDesc('Character threshold; shorter fragments are ignored as non-body text.')
      .addSlider(sl => sl.setLimits(8, 60, 2).setValue(s.minSentenceLength).setDynamicTooltip().onChange(async v => { s.minSentenceLength = v; await p.saveDataAll(); }));

    containerEl.createEl('h3', { text: 'Translation service - DeepSeek' });
    const keySetting = new Setting(containerEl).setName('API key').setDesc('Stored in the plugin data file in this vault; never sent elsewhere.')
      .addText(t => {
        t.setPlaceholder('sk-...');
        t.setValue(s.apiKey);
        t.onChange(async v => { s.apiKey = v; await p.saveDataAll(); });
        return t;
      });
    keySetting.addButton(b => b.setButtonText('Read from existing script').onClick(async () => {
      try {
        const base = this.app.vault.adapter.basePath;
        const core = path.join(base, 'Automation_Scripts', 'libs', 'Translation_Exercise_Generator.core.js');
        const text = fs.readFileSync(core, 'utf8');
        const m = text.match(/API_KEY:\s*["']([^"']+)["']/);
        if (!m) throw new Error('API_KEY not found in the existing script');
        s.apiKey = m[1];
        await p.saveDataAll();
        this.display();
        new Notice('API key loaded from the existing script');
      } catch (e) {
        new Notice(`Failed to read: ${e.message}`);
      }
    }));

    new Setting(containerEl).setName('API endpoint').addText(t => t.setValue(s.apiUrl).onChange(async v => { s.apiUrl = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('Model').addText(t => t.setValue(s.model).onChange(async v => { s.model = v; await p.saveDataAll(); }));

    containerEl.createEl('h3', { text: 'Cache and data management' });
    new Setting(containerEl).setName('Audio cache directory').setDesc('Relative to the vault root; segment MP3 files are stored in its audio subdirectory.')
      .addText(t => t.setValue(s.cacheDir).onChange(async v => { s.cacheDir = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('Clear all reading progress').addButton(b => b.setButtonText('Clear').setWarning().onClick(async () => {
      p.data.progress = {};
      await p.saveDataAll();
      new Notice('Reading progress cleared');
    }));
    new Setting(containerEl).setName('Clear translation cache').addButton(b => b.setButtonText('Clear').setWarning().onClick(async () => {
      p.data.translations = {};
      await p.saveDataAll();
      new Notice('Translation cache cleared; it will be refetched');
    }));

    const stats = containerEl.createEl('p', { cls: 'sd-settings-stats' });
    stats.textContent = `${Object.keys(p.data.progress).length} notes with saved progress, ${Object.keys(p.data.translations).length} cached translations.`;
  }
}

module.exports = LexDictatePlugin;
