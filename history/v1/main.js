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

const VIEW_TYPE = 'sentence-dictation-view';

const DEFAULT_SETTINGS = {
  enabled: false,
  pythonPath: 'C:\\Users\\User\\.workbuddy\\binaries\\python\\envs\\default\\Scripts\\python.exe',
  voiceEn: 'en-US-AvaMultilingualNeural',
  voiceDe: 'de-DE-TanjaNeural',
  voiceZh: 'zh-CN-XiaoxiaoNeural',
  forceVoice: '',
  rate: -5,
  hoverPeekMs: 2500,
  autoPlay: false,
  followCursor: false,
  minSentenceLength: 18,
  apiKey: '',
  apiUrl: 'https://api.deepseek.com/chat/completions',
  model: 'deepseek-chat',
  translateTimeoutMs: 25000,
  cacheDir: '.ai-cache/sentence-dictation',
};

/* ------------------------------------------------------------------ */
/* 文本处理：保留原文偏移量的 Markdown 清洗 + 智能分句                  */
/* ------------------------------------------------------------------ */

function maskPreservingNewlines(text, regexes) {
  let out = text;
  for (const re of regexes) {
    out = out.replace(re, (m) => m.replace(/[^\n]/g, ' '));
  }
  return out;
}

function findLinkClose(s, start) {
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

// 清除行内 Markdown 标记，同时为每个可见字符保留其在原文中的绝对偏移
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
    if (c === '!' && s[i + 1] === '[') {
      const e = findLinkClose(s, i + 2);
      if (e) { i = e.end; continue; }
    }
    if (c === '[') {
      const e = findLinkClose(s, i + 1);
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

// 在一段连续文本上分句；返回带绝对偏移的句子
function splitBlock(text, map) {
  const work = text.split('');
  const masked = new Array(text.length).fill(false);
  const markDot = (idx) => { if (idx >= 0 && idx < masked.length) masked[idx] = true; };
  let m;

  // 省略号：除最后一个点外全部替换为占位符，避免误切
  const ellipsis = /\.\.\.+/g;
  while ((m = ellipsis.exec(text))) {
    for (let k = m.index; k < m.index + m[0].length - 1; k++) work[k] = '\u0002';
  }
  // 常见缩写、小数、单字母首字母后的句点不参与切分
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
/* 主插件                                                              */
/* ------------------------------------------------------------------ */

class SentenceDictationPlugin extends Plugin {
  async onload() {
    await this.loadDataAll();

    this.view = null;
    this.sentences = [];
    this.currentIndex = 0;
    this.currentFile = null;
    this.lineStarts = [];
    this.pinned = false;
    this.peeking = false;
    this.peekTimer = null;
    this.audio = null;
    this.audioUrl = null;
    this.playToken = 0;
    this.cursorSentence = null;
    this.audioJobs = new Map();
    this.transJobs = new Set();

    this.ribbonIcon = this.addRibbonIcon('headphones', '句子听写：显示/隐藏侧栏', () => {
      this.toggle();
    });
    this.ribbonIcon.toggleClass('sd-ribbon-active', this.settings.enabled);

    this.addCommand({
      id: 'toggle',
      name: '显示/隐藏句子听写侧栏',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'D' }],
      callback: () => this.toggle(),
    });
    this.addCommand({
      id: 'next', name: '下一句',
      callback: () => { if (this.settings.enabled) this.setCurrent(this.currentIndex + 1); },
    });
    this.addCommand({
      id: 'prev', name: '上一句',
      callback: () => { if (this.settings.enabled) this.setCurrent(this.currentIndex - 1); },
    });
    this.addCommand({
      id: 'play', name: '播放/停止当前句',
      callback: () => { if (this.settings.enabled) this.audio ? this.stopAudio() : this.playCurrent(); },
    });
    this.addCommand({
      id: 'reveal', name: '固定显示/重新模糊当前句',
      callback: () => {
        if (!this.settings.enabled) return;
        this.pinned = !this.pinned;
        clearTimeout(this.peekTimer);
        this.peeking = false;
        this.view?.applyReveal();
      },
    });
    this.addCommand({
      id: 'goto-cursor', name: '跳到编辑器光标所在句',
      callback: () => { if (this.settings.enabled) this.goToCursor(); },
    });

    this.registerView(VIEW_TYPE, (leaf) => new DictationView(leaf, this));
    this.addSettingTab(new DictationSettingTab(this.app, this));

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
    clearTimeout(this.peekTimer);
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.detach();
    if (this.ribbonIcon) this.ribbonIcon.remove();
  }

  async loadDataAll() {
    const stored = (await this.loadData()) || {};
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
      new Notice('句子听写已启用 · Ctrl+Shift+D 可关闭');
    } else {
      this.stopAudio();
      clearTimeout(this.peekTimer);
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.detach();
      new Notice('句子听写已关闭');
    }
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
    const idx = rec && Number.isInteger(rec.index)
      ? Math.min(Math.max(rec.index, 0), Math.max(this.sentences.length - 1, 0))
      : 0;
    this.setCurrent(idx, { silent: true });
    this.view?.render();
    this.ensureTranslation(this.currentIndex);
    if (rec && rec.index > 0) {
      new Notice(`《${target.basename}》上次进行到第 ${rec.index + 1} 句`);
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
    // 关键语义：切换句子不保留任何显示状态
    this.pinned = false;
    this.peeking = false;
    clearTimeout(this.peekTimer);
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
        this.view?.setTranslation(`译文获取失败：${msg}`, key, false, true);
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
        const m = feedback.match(/1\.\s*标准译文[:：]\s*([\s\S]*?)(?=2\.\s*评分)/);
        if (m && m[1].trim()) return m[1].trim();
        if (typeof obj.translation === 'string' && obj.translation.trim()) return obj.translation.trim();
      } catch (e) { /* 文件不存在或格式不同，继续尝试下一个 */ }
    }
    return '';
  }

  async deepSeekTranslate(text) {
    if (!this.settings.apiKey) throw new Error('未配置 DeepSeek API Key');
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
          { role: 'system', content: '你是一位严谨的翻译者。把用户给出的英文或德文句子翻译成自然、准确的简体中文。只输出译文本身，不要解释、不要加引号、不要输出原文。' },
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
    if (!out) throw new Error('API 返回空译文');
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
          reject(new Error((stderr || err.message || 'edge-tts 失败').slice(0, 240)));
          return;
        }
        if (!fs.existsSync(file) || fs.statSync(file).size < 1024) {
          reject(new Error('edge-tts 未生成有效音频'));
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
    this.view?.updatePlayIcon(true, '生成中');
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
        new Notice('音频播放失败');
      };
      await audio.play();
      this.view?.updatePlayIcon(true);
    } catch (e) {
      if (token !== this.playToken) return;
      this.view?.updatePlayIcon(false);
      new Notice(`音频生成失败：${e && e.message ? e.message : e}`);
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
      new Notice('当前光标不在可朗读的句子上');
      return;
    }
    this.setCurrent(this.cursorSentence.index, { byCursor: true });
  }

  readSelection() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const text = view?.editor?.getSelection()?.trim();
    if (!text) {
      new Notice('请先在笔记中选中一段文字');
      return;
    }
    this.playCustomText(text);
  }

  async playCustomText(text) {
    this.stopAudio();
    const token = this.playToken;
    this.view?.updatePlayIcon(true, '生成中');
    try {
      const file = await this.ensureAudio(text);
      if (token !== this.playToken) return;
      const buf = fs.readFileSync(file);
      const url = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
      const audio = new Audio(url);
      this.audio = audio;
      this.audioUrl = url;
      audio.onended = () => { if (token === this.playToken) { this.stopAudio(); new Notice('自定义句子播放完毕'); } };
      await audio.play();
      new Notice('正在朗读选中内容（不记录进度）');
    } catch (e) {
      if (token === this.playToken) {
        this.view?.updatePlayIcon(false);
        new Notice(`朗读失败：${e && e.message ? e.message : e}`);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 右侧栏视图                                                          */
/* ------------------------------------------------------------------ */

function makeEl(tag, cls, parent) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (parent) parent.appendChild(el);
  return el;
}

class DictationView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.translationKey = null;
    this.lastTranslation = '';
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '句子听写'; }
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

    const header = makeEl('div', 'sd-header', root);
    const titleRow = makeEl('div', 'sd-title-row', header);
    const title = makeEl('div', 'sd-title', titleRow);
    title.textContent = p.currentFile ? p.currentFile.basename : '未打开 Markdown 笔记';
    const count = makeEl('div', 'sd-count', titleRow);
    count.textContent = `${p.sentences.length ? p.currentIndex + 1 : 0} / ${p.sentences.length}`;
    this.countEl = count;
    const track = makeEl('div', 'sd-progress-track', header);
    this.progressFill = makeEl('div', 'sd-progress-fill', track);
    this.updateProgress();

    if (!p.sentences.length) {
      const empty = makeEl('div', 'sd-empty-state', root);
      empty.textContent = '当前笔记未识别到可听写的句子。\n请打开一篇包含英文/中文正文的 Markdown 笔记。';
      return;
    }

    const toolbar = makeEl('div', 'sd-toolbar', root);
    const mkBtn = (icon, label, cls, fn) => {
      const b = makeEl('button', `sd-btn ${cls || ''}`, toolbar);
      setIcon(b, icon);
      b.setAttribute('aria-label', label);
      b.title = label;
      b.onclick = fn;
      return b;
    };
    mkBtn('skip-back', '上一句', '', () => p.setCurrent(p.currentIndex - 1));
    this.playBtn = mkBtn('play', '播放当前句', 'sd-play', () => {
      if (p.audio) p.stopAudio(); else p.playCurrent();
    });
    mkBtn('skip-forward', '下一句', '', () => p.setCurrent(p.currentIndex + 1));
    mkBtn('rotate-ccw', '重新播放', '', () => p.playCurrent());

    const autoBtn = mkBtn('infinity', '连续播放下一句', '', () => {
      p.settings.autoPlay = !p.settings.autoPlay;
      p.saveDataAll();
      autoBtn.toggleClass('is-active', p.settings.autoPlay);
    });
    autoBtn.toggleClass('is-active', p.settings.autoPlay);

    makeEl('div', 'sd-spacer', toolbar);

    const voiceSelect = makeEl('select', 'sd-select', toolbar);
    voiceSelect.title = '音色';
    const voices = [
      ['', '自动（按语言）'],
      [p.settings.voiceEn, `EN · ${p.settings.voiceEn}`],
      [p.settings.voiceDe, `DE · ${p.settings.voiceDe}`],
      [p.settings.voiceZh, `ZH · ${p.settings.voiceZh}`],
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
      new Notice('音色已更新，下一句生效');
    };

    const rate = makeEl('input', 'sd-range', toolbar);
    rate.type = 'range';
    rate.min = '-30'; rate.max = '40'; rate.step = '5';
    rate.value = String(p.settings.rate);
    rate.title = `语速 ${p.settings.rate}%`;
    rate.oninput = () => {
      p.settings.rate = Number(rate.value);
      rate.title = `语速 ${p.settings.rate}%`;
      p.saveDataAll();
    };

    this.cardEl = makeEl('div', 'sd-card', root);
    this.renderCard();

    const cursorBox = makeEl('div', 'sd-section', root);
    const ct = makeEl('div', 'sd-section-title', cursorBox);
    ct.textContent = '编辑器光标';
    this.cursorLine = makeEl('div', 'sd-cursor-line', cursorBox);
    this.updateCursorInfo();
    const cursorBtns = makeEl('div', 'sd-toolbar', cursorBox);
    cursorBtns.style.margin = '8px 0 0 0';
    const mkSmall = (label, fn, active) => {
      const b = makeEl('button', 'sd-btn', cursorBtns);
      b.textContent = label;
      b.onclick = fn;
      if (active !== undefined) b.toggleClass('is-active', active);
      return b;
    };
    mkSmall('定位光标句', () => p.goToCursor());
    mkSmall('朗读选中内容', () => p.readSelection());
    const followBtn = mkSmall('跟随光标', () => {
      p.settings.followCursor = !p.settings.followCursor;
      p.saveDataAll();
      followBtn.toggleClass('is-active', p.settings.followCursor);
    }, p.settings.followCursor);

    const details = makeEl('details', 'sd-list', root);
    const summary = makeEl('summary', '', details);
    summary.textContent = `全部句子（${p.sentences.length}）· 点击跳转`;
    this.listEl = makeEl('div', 'sd-sent-list', details);
    this.renderList();

    const resetBtn = makeEl('button', 'sd-btn', root);
    resetBtn.textContent = '重置本篇进度';
    resetBtn.style.cssText = 'margin-top:12px;width:100%;';
    resetBtn.onclick = async () => {
      delete p.data.progress[p.currentFile.path];
      await p.saveDataAll();
      p.setCurrent(0, { force: true, byCursor: true });
      new Notice('本篇进度已重置');
    };
  }

  renderCard() {
    if (!this.cardEl) return;
    const p = this.plugin;
    const sent = p.sentences[p.currentIndex];
    if (!sent) return;
    this.cardEl.empty();
    const badge = makeEl('span', 'sd-index', this.cardEl);
    badge.textContent = `第 ${p.currentIndex + 1} 句 · ${langLabel(sent.text)}`;

    this.origEl = makeEl('div', 'sd-original sd-masked', this.cardEl);
    this.origEl.textContent = sent.text;
    makeEl('div', 'sd-divider', this.cardEl);
    this.transEl = makeEl('div', 'sd-translation sd-masked', this.cardEl);
    const cached = p.getTranslation(p.currentIndex);
    this.translationKey = p.getTranslationKey(p.currentIndex);
    this.lastTranslation = cached;
    this.transEl.textContent = cached || '译文准备中…';
    this.transEl.toggleClass('sd-empty', !cached);

    const hint = makeEl('div', 'sd-hint', this.cardEl);
    const dot = makeEl('span', 'sd-pin-dot', hint);
    const label = makeEl('span', '', hint);
    label.textContent = '悬停短暂显示 · 点击固定显示 · 切换句子后重新模糊';
    this.pinDot = dot;
    this.hintLabel = label;

    this.cardEl.onmouseenter = () => {
      if (p.pinned) return;
      clearTimeout(p.peekTimer);
      p.peeking = true;
      this.applyReveal();
      p.peekTimer = setTimeout(() => {
        if (!p.pinned) { p.peeking = false; this.applyReveal(); }
      }, p.settings.hoverPeekMs);
    };
    this.cardEl.onmouseleave = () => {
      if (p.pinned) return;
      clearTimeout(p.peekTimer);
      p.peeking = false;
      this.applyReveal();
    };
    this.cardEl.onclick = (ev) => {
      if (ev.target.closest('button, select, input, a')) return;
      p.pinned = !p.pinned;
      p.peeking = false;
      clearTimeout(p.peekTimer);
      this.applyReveal();
    };
    this.applyReveal();
    this.countEl.textContent = `${p.currentIndex + 1} / ${p.sentences.length}`;
    this.updateProgress();
    this.updateSelection();
  }

  applyReveal() {
    if (!this.origEl || !this.transEl) return;
    const reveal = this.plugin.pinned || this.plugin.peeking;
    this.origEl.classList.toggle('sd-revealed', reveal);
    this.origEl.classList.toggle('sd-masked', !reveal);
    this.transEl.classList.toggle('sd-revealed', reveal);
    this.transEl.classList.toggle('sd-masked', !reveal);
    this.cardEl.toggleClass('is-pinned', this.plugin.pinned);
    if (this.hintLabel) {
      this.hintLabel.textContent = this.plugin.pinned
        ? '已固定显示 · 再次点击恢复模糊'
        : '悬停短暂显示 · 点击固定显示 · 切换句子后重新模糊';
    }
  }

  setTranslation(text, key, loading, failed) {
    if (!this.transEl || key !== this.translationKey) return;
    this.lastTranslation = text;
    this.transEl.textContent = text || (loading ? '译文准备中…' : '暂无译文');
    this.transEl.toggleClass('sd-empty', !text || failed);
  }

  updateProgress() {
    if (!this.progressFill) return;
    const p = this.plugin;
    const pct = p.sentences.length > 1 ? (p.currentIndex / (p.sentences.length - 1)) * 100 : 0;
    this.progressFill.style.width = `${pct}%`;
  }

  updateSelection() {
    if (!this.listEl) return;
    const items = this.listEl.querySelectorAll('.sd-sent-item');
    items.forEach((el, i) => el.toggleClass('is-current', i === this.plugin.currentIndex));
    const current = items[this.plugin.currentIndex];
    if (current) current.scrollIntoView({ block: 'nearest' });
  }

  updateCursorInfo() {
    if (!this.cursorLine) return;
    const s = this.plugin.cursorSentence;
    this.cursorLine.empty();
    if (!s) {
      this.cursorLine.textContent = '把编辑光标放入正文句子中，即可定位或朗读该句。';
      return;
    }
    const b = makeEl('b', '', this.cursorLine);
    b.textContent = `第 ${s.index + 1} 句：`;
    this.cursorLine.appendChild(document.createTextNode(s.text.slice(0, 120)));
  }

  updatePlayIcon(playing, text) {
    if (!this.playBtn) return;
    setIcon(this.playBtn, playing ? 'pause' : 'play');
    this.playBtn.setAttribute('aria-label', text || (playing ? '停止播放' : '播放当前句'));
    this.playBtn.title = text || (playing ? '停止播放' : '播放当前句');
  }

  renderList() {
    if (!this.listEl) return;
    this.listEl.empty();
    this.plugin.sentences.forEach((s, i) => {
      const item = makeEl('button', 'sd-sent-item', this.listEl);
      const n = makeEl('span', 'sd-n', item);
      n.textContent = String(i + 1);
      const t = makeEl('span', 'sd-t', item);
      t.textContent = s.text;
      item.onclick = () => this.plugin.setCurrent(i);
    });
    this.updateSelection();
  }
}

/* ------------------------------------------------------------------ */
/* 设置面板                                                            */
/* ------------------------------------------------------------------ */

class DictationSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const p = this.plugin;
    const s = p.settings;
    containerEl.empty();

    new Setting(containerEl).setName('运行状态').setDesc('启用后右侧栏显示听写界面；关闭后完全不显示。快捷键 Ctrl+Shift+D。')
      .addToggle(t => t.setValue(s.enabled).onChange(async v => { s.enabled = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('Python 路径').setDesc('包含 edge-tts 的 Python 解释器，用于逐句合成音频。')
      .addText(t => t.setPlaceholder('python.exe').setValue(s.pythonPath).onChange(async v => { s.pythonPath = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('英文音色').addText(t => t.setValue(s.voiceEn).onChange(async v => { s.voiceEn = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('德文音色').addText(t => t.setValue(s.voiceDe).onChange(async v => { s.voiceDe = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('中文音色').addText(t => t.setValue(s.voiceZh).onChange(async v => { s.voiceZh = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('强制音色').setDesc('留空则按句子语言自动选择英文/德文/中文音色；填写后将用于所有句子。')
      .addText(t => t.setPlaceholder('留空 = 自动').setValue(s.forceVoice).onChange(async v => { s.forceVoice = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('语速 (%)').setDesc('-30 到 +40，负数更慢，适合听写。')
      .addSlider(sl => sl.setLimits(-30, 40, 5).setValue(s.rate).setDynamicTooltip().onChange(async v => { s.rate = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('悬停显示时长 (毫秒)').setDesc('鼠标悬停后短暂显示原文与译文的时长。')
      .addSlider(sl => sl.setLimits(600, 8000, 200).setValue(s.hoverPeekMs).setDynamicTooltip().onChange(async v => { s.hoverPeekMs = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('连续播放').setDesc('一句播完后自动播放下一句。')
      .addToggle(t => t.setValue(s.autoPlay).onChange(async v => { s.autoPlay = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('跟随编辑器光标').setDesc('在笔记中移动光标时，侧栏自动切换到光标所在句（不改写已保存的进度）。')
      .addToggle(t => t.setValue(s.followCursor).onChange(async v => { s.followCursor = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('最短句子长度').setDesc('字符数，过短的片段（标题、署名等）会被忽略。')
      .addSlider(sl => sl.setLimits(8, 60, 2).setValue(s.minSentenceLength).setDynamicTooltip().onChange(async v => { s.minSentenceLength = v; await p.saveDataAll(); }));

    containerEl.createEl('h3', { text: '翻译（DeepSeek）' });
    const keySetting = new Setting(containerEl).setName('API Key').setDesc('保存在本仓库的插件数据文件中。')
      .addText(t => {
        t.setPlaceholder('sk-...');
        t.setValue(s.apiKey);
        t.onChange(async v => { s.apiKey = v; await p.saveDataAll(); });
        return t;
      });
    keySetting.addButton(b => b.setButtonText('从现有脚本读取').onClick(async () => {
      try {
        const base = this.app.vault.adapter.basePath;
        const core = path.join(base, 'Automation_Scripts', 'libs', 'Translation_Exercise_Generator.core.js');
        const text = fs.readFileSync(core, 'utf8');
        const m = text.match(/API_KEY:\s*["']([^"']+)["']/);
        if (!m) throw new Error('未在现有脚本中找到 API_KEY');
        s.apiKey = m[1];
        await p.saveDataAll();
        this.display();
        new Notice('已读取现有脚本中的 API Key');
      } catch (e) {
        new Notice(`读取失败：${e.message}`);
      }
    }));

    new Setting(containerEl).setName('API 地址').addText(t => t.setValue(s.apiUrl).onChange(async v => { s.apiUrl = v; await p.saveDataAll(); }));
    new Setting(containerEl).setName('模型').addText(t => t.setValue(s.model).onChange(async v => { s.model = v; await p.saveDataAll(); }));

    containerEl.createEl('h3', { text: '缓存与数据' });
    new Setting(containerEl).setName('音频缓存目录').setDesc('相对仓库根目录。')
      .addText(t => t.setValue(s.cacheDir).onChange(async v => { s.cacheDir = v; await p.saveDataAll(); }));

    new Setting(containerEl).setName('清空全部进度').addButton(b => b.setButtonText('清空').setWarning().onClick(async () => {
      p.data.progress = {};
      await p.saveDataAll();
      new Notice('进度已清空');
    }));
    new Setting(containerEl).setName('清空译文缓存').addButton(b => b.setButtonText('清空').setWarning().onClick(async () => {
      p.data.translations = {};
      await p.saveDataAll();
      new Notice('译文缓存已清空，将重新获取');
    }));

    const stats = containerEl.createEl('p', { cls: 'sd-settings-stats' });
    stats.textContent = `已记录 ${Object.keys(p.data.progress).length} 篇笔记进度，${Object.keys(p.data.translations).length} 条译文缓存。`;
  }
}

module.exports = SentenceDictationPlugin;
