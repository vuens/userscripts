// ==UserScript==
// @name         YouTube 解析下载 + 字幕（iiiLab / 原生字幕轨）
// @name:zh-CN   YouTube 解析下载 + 字幕
// @namespace    doubao/youtube-iiilab-downloader
// @version      1.4.6
// @updateURL    https://raw.githubusercontent.com/vuens/userscripts/main/youtube-iiilab-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/vuens/userscripts/main/youtube-iiilab-downloader.user.js
// @description  在 YouTube 视频页「订阅」按钮右侧注入下载入口：解析各清晰度视频/音频直链，可下载字幕（SRT / VTT），并能把分轨的视频+音轨在浏览器本地合并下载（mp4 与 webm 双轨，不转码）
// @author       Doubao
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      webapi.iiilab.com
// @connect      youtube.iiilab.com
// @connect      weibo.iiilab.com
// @connect      iiilab.com
// @connect      *.iiilab.com
// @connect      googlevideo.com
// @connect      *.googlevideo.com
// @connect      www.youtube.com
// @connect      youtube.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 接口常量 ================= */
  const API_URL = 'https://webapi.iiilab.com/api/web/extract';
  const SITE = 'youtube';
  const CACHE_TTL = 10 * 60 * 1000;

  /* ================= 签名密钥：运行时从站点前端取，脚本里不写明文 =================
     站方把密钥拆成几段 base64 放在前端 bundle 里，运行 aC.map(atob).join('') 拼回来。
     这里在首次解析视频时抓 https://youtube.iiilab.com/ 的 bundle，按同样的规则还原，
     结果缓存 24 小时；接口回 422 就当作密钥已换，清缓存重新取一次。 */
  const SECRET_CACHE_KEY = 'iiilab.secret.v1';
  const SECRET_TTL = 24 * 60 * 60 * 1000;
  let secretPromise = null;

  function gmGet(key) {
    try { const raw = GM_getValue(key, ''); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }
  function gmSet(key, val) {
    try { GM_setValue(key, JSON.stringify(val)); } catch (e) { /* 忽略 */ }
  }

  function gmFetchText(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        timeout: 20000,
        onload(res) {
          if (res.status >= 200 && res.status < 300) return resolve(res.responseText || '');
          reject(new Error('HTTP ' + res.status));
        },
        onerror() { reject(new Error('网络异常')); },
        ontimeout() { reject(new Error('请求超时')); }
      });
    });
  }

  // 从 bundle 源码里还原密钥：先找 `.map(atob).join("")` 用的变量名，再找它的 base64 数组定义
  function parseSecretFromBundle(src) {
    if (!src) return null;
    const use = src.match(/([A-Za-z_$][\w$]*)\s*\.map\(\s*atob\s*\)\s*\.join\(\s*(?:""|'')\s*\)/);
    if (!use) return null;
    const name = use[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const def = src.match(new RegExp('(?:^|[^\\w$.])' + name + '\\s*=\\s*\\[((?:\\s*"[A-Za-z0-9+/=]+"\\s*,?)+)\\]'));
    if (!def) return null;
    const parts = [];
    const re = /"([A-Za-z0-9+/=]+)"/g;
    let m;
    while ((m = re.exec(def[1]))) parts.push(m[1]);
    if (!parts.length) return null;
    try {
      const secret = parts.map(function (s) { return atob(s); }).join('');
      return /^[\x21-\x7e]{8,64}$/.test(secret) ? secret : null;
    } catch (e) { return null; }
  }

  // 抓站点首页 → 找 bundle 地址 → 解析密钥
  async function resolveSecret() {
    const urls = [];
    let html = '';
    try { html = await gmFetchText('https://youtube.iiilab.com/'); } catch (e) { /* 首页抓不到就直接试 www */ }
    const re = /<script[^>]+src=["']([^"']+\.js[^"']*)["']/g;
    let m;
    while ((m = re.exec(html))) {
      const u = m[1];
      if (/googletagmanager|google-analytics|\/gtag\//.test(u)) continue;
      try { urls.push(new URL(u, 'https://youtube.iiilab.com/').href); } catch (e) { /* 跳过 */ }
    }
    const fallback = await (async () => {
      try {
        const h = await gmFetchText('https://www.iiilab.com/');
        const r2 = /<script[^>]+src=["']([^"']+\.js[^"']*)["']/g;
        const out = [];
        let x;
        while ((x = r2.exec(h))) {
          try { out.push(new URL(x[1], 'https://www.iiilab.com/').href); } catch (e) { /* 跳过 */ }
        }
        return out;
      } catch (e) { return []; }
    })();
    fallback.forEach(function (u) { if (!/googletagmanager|google-analytics/.test(u)) urls.push(u); });

    for (const u of urls) {
      if (!/iiilab\.com/.test(u)) continue;
      let src = '';
      try { src = await gmFetchText(u); } catch (e) { continue; }
      const secret = parseSecretFromBundle(src);
      if (secret) {
        gmSet(SECRET_CACHE_KEY, { s: secret, t: Date.now(), u: u });
        return secret;
      }
    }
    throw new Error('签名密钥解析失败，站点可能改版了');
  }

  function getSecret() {
    const cached = gmGet(SECRET_CACHE_KEY);
    if (cached && cached.s && (Date.now() - cached.t) < SECRET_TTL) return Promise.resolve(cached.s);
    if (!secretPromise) {
      secretPromise = resolveSecret().catch(function (err) {
        secretPromise = null;
        if (cached && cached.s) return cached.s; // 取不到就用过期缓存顶着
        throw err;
      });
    }
    return secretPromise;
  }

  function dropSecretCache() {
    try { GM_setValue(SECRET_CACHE_KEY, ''); } catch (e) { /* 忽略 */ }
    secretPromise = null;
  }

  /* ================= MD5（UTF-8，纯 JS，不依赖外部库） ================= */
  const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  const MD5_K = (() => {
    const k = new Uint32Array(64);
    for (let i = 0; i < 64; i++) k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
    return k;
  })();

  function md5(input) {
    const bytes = new TextEncoder().encode(input);
    const len = bytes.length;
    const blocks = Math.floor((len + 9 + 63) / 64);
    const words = new Uint32Array(blocks * 16);
    for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i & 3) * 8);
    words[len >> 2] |= 0x80 << ((len & 3) * 8);
    const bits = len * 8;
    words[blocks * 16 - 2] = bits >>> 0;
    words[blocks * 16 - 1] = Math.floor(bits / 4294967296) >>> 0;

    let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
    for (let off = 0; off < words.length; off += 16) {
      let A = a, B = b, C = c, D = d;
      for (let i = 0; i < 64; i++) {
        let f, g;
        if (i < 16) { f = (B & C) | (~B & D); g = i; }
        else if (i < 32) { f = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
        else if (i < 48) { f = B ^ C ^ D; g = (3 * i + 5) & 15; }
        else { f = C ^ (B | ~D); g = (7 * i) & 15; }
        const tmp = D;
        D = C; C = B;
        const sum = (A + f + MD5_K[i] + words[off + g]) >>> 0;
        B = (B + ((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i])))) >>> 0;
        A = tmp;
      }
      a = (a + A) >>> 0; b = (b + B) >>> 0; c = (c + C) >>> 0; d = (d + D) >>> 0;
    }
    const out = new Uint8Array(16);
    [a, b, c, d].forEach((v, i) => {
      out[i * 4] = v; out[i * 4 + 1] = v >>> 8; out[i * 4 + 2] = v >>> 16; out[i * 4 + 3] = v >>> 24;
    });
    return Array.from(out, (x) => x.toString(16).padStart(2, '0')).join('');
  }

  /* ================= 视频直链解析请求 ================= */
  async function extract(url) {
    const secret = await getSecret();
    const ts = String(Math.floor(Date.now() / 1000));
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: API_URL,
        headers: {
          'Content-Type': 'application/json',
          'G-Timestamp': ts,
          'G-Footer': md5(url + SITE + ts + secret)
        },
        data: JSON.stringify({ url: url, site: SITE }),
        anonymous: true, // 与站点 fetch 的默认凭据模式一致，不带 Cookie
        timeout: 90000,
        onload(res) {
          let data = null;
          try { data = JSON.parse(res.responseText); } catch (e) { /* 非 JSON */ }
          if (res.status === 200 && data && data.medias) return resolve(data);
          if (res.status === 422) dropSecretCache(); // 密钥失效，下次重新从站点取
          reject(new Error(friendlyError(res.status, data && data.message)));
        },
        onerror() { reject(new Error('网络异常，连不上解析服务')); },
        ontimeout() { reject(new Error('解析超时，请重试')); }
      });
    });
  }

  function friendlyError(status, msg) {
    const extra = msg ? '（' + msg + '）' : '';
    if (status === 422) return '接口校验失败，站方可能已更新签名密钥' + extra;
    if (status === 429) return '请求太频繁了，歇一分钟再试';
    if (status === 403) return '解析被拒绝，换个网络或稍后再试' + extra;
    if (status === 0) return '网络异常' + extra;
    return (msg || '解析失败') + (status ? '（HTTP ' + status + '）' : '');
  }

  /* ================= 通用工具 ================= */
  function currentVideoId() {
    if (location.hostname === 'youtu.be') {
      return location.pathname.slice(1).split(/[/?#]/)[0] || null;
    }
    if (location.pathname === '/watch') {
      return new URLSearchParams(location.search).get('v');
    }
    const m = location.pathname.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{5,})/);
    return m ? m[1] : null;
  }

  function fmtSize(bytes) {
    if (!bytes || bytes < 0) return '';
    const mb = bytes / 1048576;
    return (mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB');
  }

  function fmtDur(sec) {
    if (!sec) return '';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(ss).padStart(2, '0');
  }

  function safeName(str) {
    return String(str || 'video')
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90) || 'video';
  }

  function guessAudioExt(v) {
    const e = (v.audio_ext || '').toLowerCase();
    if (e === 'm4a' || e === 'mp4') return 'm4a';
    if (e === 'weba' || e === 'webm') return 'weba';
    return e || 'm4a';
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function pageTitle() {
    return document.title.replace(/\s*-\s*YouTube\s*$/, '');
  }

  function pageDuration() {
    const v = document.querySelector('video');
    return v && isFinite(v.duration) ? v.duration : 0;
  }

  /* ================= 视频 / 音频下载 ================= */
  function triggerDownload(url, filename) {
    if (!url) return;
    if (typeof GM_download === 'function') {
      let settled = false;
      try {
        GM_download({
          url: url,
          name: filename,
          saveAs: false,
          onerror: () => { if (!settled) { settled = true; anchorDownload(url, filename, true); } }
        });
        return;
      } catch (e) { /* 管理器不支持该参数时走兜底 */ }
    }
    anchorDownload(url, filename, true);
  }

  function anchorDownload(url, filename, external) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    if (external) { a.rel = 'noreferrer'; a.target = '_blank'; }
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
  }

  function saveTextFile(filename, text) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    anchorDownload(url, filename, false);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  /* ================= 字幕：来源为 YouTube 自带字幕轨 ================= */
  let subs = [];
  let subsExpanded = false;
  let currentTitle = '';

  function readPlayerResponse() {
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        const r = player.getPlayerResponse();
        if (r && r.captions) return r;
      }
    } catch (e) { /* 忽略 */ }
    try {
      const w = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
      if (w.ytInitialPlayerResponse && w.ytInitialPlayerResponse.captions) return w.ytInitialPlayerResponse;
    } catch (e) { /* 忽略 */ }
    return null;
  }

  function pickTracks(pr) {
    const t = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer &&
      pr.captions.playerCaptionsTracklistRenderer.captionTracks;
    return Array.isArray(t) ? t.filter((x) => x && (x.baseUrl || x.url)) : [];
  }

  function extractCaptionTracks(html) {
    if (!html) return [];
    const at = html.indexOf('"captionTracks":');
    if (at < 0) return [];
    const start = html.indexOf('[', at);
    if (start < 0) return [];
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (!depth) {
          try { return JSON.parse(html.slice(start, i + 1)); } catch (e) { return []; }
        }
      }
    }
    return [];
  }

  function normalizeTracks(list) {
    const out = (list || []).map((t) => {
      let name = '';
      if (t.name) {
        if (typeof t.name === 'string') name = t.name;
        else if (t.name.simpleText) name = t.name.simpleText;
        else if (t.name.runs && t.name.runs[0]) name = t.name.runs[0].text;
      }
      return {
        url: t.baseUrl || t.url,
        lang: t.languageCode || '',
        name: name || t.languageCode || '未知',
        asr: t.kind === 'asr'
      };
    }).filter((t) => t.url);
    out.sort((a, b) => (a.asr - b.asr) || String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
    return out;
  }

  function loadSubs(id) {
    const local = pickTracks(readPlayerResponse());
    if (local.length) {
      subs = normalizeTracks(local);
      return Promise.resolve(subs);
    }
    // 播放器里读不到时，兜底抓一次视频页 HTML
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: 'https://www.youtube.com/watch?v=' + id + '&hl=zh-CN',
        timeout: 20000,
        onload(res) {
          subs = normalizeTracks(extractCaptionTracks(res.responseText));
          resolve(subs);
        },
        onerror() { subs = []; resolve(subs); },
        ontimeout() { subs = []; resolve(subs); }
      });
    });
  }

  function subsHtml() {
    if (!subs.length) {
      return '<div class="note">这个视频没有可用字幕（作者没上传，也没有自动生成的轨道）。</div>';
    }
    const limit = subsExpanded ? subs.length : 6;
    const rows = subs.slice(0, limit).map((t, i) => {
      const meta = [t.lang, t.asr ? '自动生成' : ''].filter(Boolean).join(' · ');
      return '<div class="row">' +
        '<div class="q"><b>' + escapeHtml(t.name) + '</b><span>' + escapeHtml(meta) + '</span></div>' +
        '<button class="dl sub" data-sub="' + i + '" data-f="srt">SRT</button>' +
        '<button class="dl sub" data-sub="' + i + '" data-f="vtt">VTT</button>' +
        '</div>';
    }).join('');
    const more = subs.length > 6
      ? '<button class="more" data-more="1">' + (subsExpanded ? '收起' : '展开全部 ' + subs.length + ' 种语言') + '</button>'
      : '';
    return '<div class="sec">来自 YouTube 字幕轨 · ' + subs.length + ' 种语言</div>' + rows + more;
  }

  function requestText(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        timeout: 30000,
        onload(res) {
          if (res.status >= 200 && res.status < 300) {
            if (res.responseText) return resolve(res.responseText);
            return reject(new Error('字幕内容为空（YouTube 未返回，可能该轨需要登录或当前网络被限制）'));
          }
          reject(new Error('字幕获取失败（HTTP ' + res.status + '）'));
        },
        onerror() { reject(new Error('字幕获取失败，检查网络')); },
        ontimeout() { reject(new Error('字幕获取超时')); }
      });
    });
  }

  function fetchTrack(baseUrl) {
    const withJson = baseUrl + (baseUrl.indexOf('?') > -1 ? '&' : '?') + 'fmt=json3';
    return requestText(withJson).catch(() => requestText(baseUrl));
  }

  function decodeEntities(str) {
    return String(str)
      .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(parseInt(d, 10)))
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  }

  function parseCues(text) {
    const src = String(text || '').trim();
    const cues = [];
    if (!src) return cues;

    if (src.charAt(0) === '{') {
      let data = null;
      try { data = JSON.parse(src); } catch (e) { return cues; }
      (data.events || []).forEach((ev) => {
        if (!ev.segs) return;
        const t = ev.segs.map((s) => s.utf8 || '').join('')
          .replace(/<\/?[a-z][^>]*>/gi, '')
          .replace(/\s+/g, ' ').trim();
        if (!t) return;
        const start = (ev.tStartMs || 0) / 1000;
        cues.push({ start: start, end: start + (ev.dDurationMs || 0) / 1000, text: t });
      });
      return cues;
    }

    // XML: <text start="1.23" dur="2.5">…</text>
    const re = /<text\b[^>]*\bstart="([\d.]+)"[^>]*\bdur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
    let m;
    while ((m = re.exec(src))) {
      const t = decodeEntities(m[3].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const start = parseFloat(m[1]) || 0;
      cues.push({ start: start, end: start + (parseFloat(m[2]) || 0), text: t });
    }
    return cues;
  }

  function srtTime(sec) {
    const ms = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' +
      String(s).padStart(2, '0') + ',' + String(r).padStart(3, '0');
  }

  function vttTime(sec) {
    return srtTime(sec).replace(',', '.');
  }

  function buildSrt(cues) {
    return cues.map((c, i) =>
      (i + 1) + '\r\n' + srtTime(c.start) + ' --> ' + srtTime(c.end) + '\r\n' + c.text + '\r\n'
    ).join('\r\n');
  }

  function buildVtt(cues) {
    return 'WEBVTT\r\n\r\n' + cues.map((c) =>
      vttTime(c.start) + ' --> ' + vttTime(c.end) + '\r\n' + c.text + '\r\n'
    ).join('\r\n');
  }

  function downloadSub(btn, index, fmt) {
    const track = subs[index];
    if (!track) return;
    const old = btn.textContent;
    btn.textContent = '…';
    btn.disabled = true;
    fetchTrack(track.url).then((text) => {
      const cues = parseCues(text);
      if (!cues.length) throw new Error('这条字幕是空的');
      const body = fmt === 'vtt' ? buildVtt(cues) : buildSrt(cues);
      const name = safeName(currentTitle || pageTitle()) + '_' + (track.lang || 'sub') + '.' + fmt;
      saveTextFile(name, body);
      showToast(fmt.toUpperCase() + ' 已保存（' + cues.length + ' 条）');
    }).catch((err) => {
      showToast((err && err.message) || '字幕下载失败');
    }).then(() => {
      btn.textContent = old;
      btn.disabled = false;
      positionPanel();
    });
  }

  /* ================= 视频+音轨 本地合并（fMP4 直拼，不转码、不上传） ================= */
  const MERGE_MAX_BYTES = 900 * 1024 * 1024;

  function rdU32(u8, o) {
    return ((u8[o] << 24) >>> 0) + (u8[o + 1] << 16) + (u8[o + 2] << 8) + u8[o + 3];
  }
  function wrU32(u8, o, v) {
    u8[o] = (v >>> 24) & 255; u8[o + 1] = (v >>> 16) & 255;
    u8[o + 2] = (v >>> 8) & 255; u8[o + 3] = v & 255;
  }
  function rdU64(u8, o) { return rdU32(u8, o) * 4294967296 + rdU32(u8, o + 4); }

  function parseBoxes(u8, start, end) {
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = rdU32(u8, p);
      const type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
      let header = 8;
      if (size === 1) { size = rdU64(u8, p + 8); header = 16; }
      else if (size === 0) size = end - p;
      if (size < header || p + size > end) break;
      out.push({ type: type, start: p, size: size, dataStart: p + header, dataEnd: p + size });
      p += size;
    }
    return out;
  }
  function kid(list, type) {
    for (let i = 0; i < list.length; i++) if (list[i].type === type) return list[i];
    return null;
  }
  function kidsOf(u8, box) { return parseBoxes(u8, box.dataStart, box.dataEnd); }

  function mvhdInfo(u8, mvhd) {
    const v = u8[mvhd.dataStart];
    return {
      version: v,
      timescale: v === 1 ? rdU32(u8, mvhd.dataStart + 20) : rdU32(u8, mvhd.dataStart + 12),
      durAt: mvhd.dataStart + (v === 1 ? 24 : 16),
      nextAt: mvhd.dataStart + (v === 1 ? 108 : 96)
    };
  }

  function trakInfo(u8, trak) {
    const mdia = kid(kidsOf(u8, trak), 'mdia');
    const mdhd = mdia ? kid(kidsOf(u8, mdia), 'mdhd') : null;
    const tkhd = kid(kidsOf(u8, trak), 'tkhd');
    if (!mdhd || !tkhd) return null;
    const mv = u8[mdhd.dataStart], tv = u8[tkhd.dataStart];
    return {
      tkhdVersion: tv,
      idAt: tkhd.dataStart + (tv === 1 ? 20 : 12),
      durAt: tkhd.dataStart + (tv === 1 ? 28 : 20),
      timescale: mv === 1 ? rdU32(u8, mdhd.dataStart + 20) : rdU32(u8, mdhd.dataStart + 12)
    };
  }

  function makeTrex(trackId) {
    const b = new Uint8Array(32);
    wrU32(b, 0, 32); b[4] = 116; b[5] = 114; b[6] = 101; b[7] = 120; // 'trex'
    wrU32(b, 8, 0);             // version + flags
    wrU32(b, 12, trackId);      // track_ID
    wrU32(b, 16, 1);            // default_sample_description_index
    wrU32(b, 20, 0);            // default_sample_duration
    wrU32(b, 24, 0);            // default_sample_size
    wrU32(b, 28, 0);            // default_sample_flags
    return b;
  }

  /* 收集分片：每个 moof 连同紧跟的 mdat；时间轴取自 tfdt */
  function collectFragments(u8, timescale, totalDur) {
    const top = parseBoxes(u8, 0, u8.length);
    const out = [];
    for (let i = 0; i < top.length; i++) {
      if (top[i].type !== 'moof') continue;
      const mdat = top[i + 1] && top[i + 1].type === 'mdat' ? top[i + 1] : null;
      let t = -1;
      const traf = kid(kidsOf(u8, top[i]), 'traf');
      if (traf) {
        const tfdt = kid(kidsOf(u8, traf), 'tfdt');
        if (tfdt) {
          const v = u8[tfdt.dataStart];
          t = v === 1 ? rdU64(u8, tfdt.dataStart + 4) : rdU32(u8, tfdt.dataStart + 4);
        }
      }
      out.push({ moof: top[i], mdat: mdat, t: t >= 0 ? t / timescale : -1 });
      if (mdat) i++;
    }
    const missing = out.filter((f) => f.t < 0).length;
    if (missing) {
      const step = totalDur > 0 ? totalDur / Math.max(1, out.length) : 0;
      out.forEach((f, i) => { if (f.t < 0) f.t = i * step; });
    }
    return out;
  }

  /* 把 moof 拷贝一份，改写 mfhd 序号与 tfhd 的 track_ID（尺寸不变） */
  function patchMoof(src, start, size, seq, trackId) {
    const copy = src.slice(start, start + size);
    const top = parseBoxes(copy, 0, copy.length);
    const moof = kid(top, 'moof') || top[0];
    const inner = moof ? parseBoxes(copy, moof.dataStart, moof.dataEnd) : [];
    const mfhd = kid(inner, 'mfhd');
    if (mfhd) wrU32(copy, mfhd.dataStart + 4, seq);
    inner.filter((b) => b.type === 'traf').forEach((traf) => {
      const tfhd = kid(parseBoxes(copy, traf.dataStart, traf.dataEnd), 'tfhd');
      if (tfhd) wrU32(copy, tfhd.dataStart + 4, trackId);
    });
    return copy;
  }

  /* 合并：视频 fMP4 + 音频 fMP4 → 单文件 fMP4（音视频双轨，样本数据原样拷贝） */
  function mergeMp4(videoArr, audioArr) {
    const V = new Uint8Array(videoArr);
    const A = new Uint8Array(audioArr);
    const vTop = parseBoxes(V, 0, V.length);
    const aTop = parseBoxes(A, 0, A.length);
    const vMoov = kid(vTop, 'moov'), aMoov = kid(aTop, 'moov');
    if (!vMoov || !aMoov) throw new Error('不是分片 MP4（缺 moov）');

    const vKids = kidsOf(V, vMoov), aKids = kidsOf(A, aMoov);
    const vMvhd = kid(vKids, 'mvhd'), vTrak = kid(vKids, 'trak'), vMvex = kid(vKids, 'mvex');
    const aMvhd = kid(aKids, 'mvhd'), aTrak = kid(aKids, 'trak'), aMvex = kid(aKids, 'mvex');
    if (!vMvhd || !vTrak || !aTrak || !aMvhd) throw new Error('缺少 mvhd/trak');

    const vInfo = trakInfo(V, vTrak), aInfo = trakInfo(A, aTrak);
    if (!vInfo || !aInfo) throw new Error('缺少 mdhd/tkhd');
    const vMovie = mvhdInfo(V, vMvhd), aMovie = mvhdInfo(A, aMvhd);

    /* mvhd：沿用视频的时基，时长取两者较大者，next_track_ID 设为 3 */
    const mvhdBytes = V.slice(vMvhd.start, vMvhd.start + vMvhd.size);
    const movieDurSec = Math.max(
      vMovie.version === 1 ? rdU64(V, vMovie.durAt) / vMovie.timescale : rdU32(V, vMovie.durAt) / vMovie.timescale,
      aMovie.version === 1 ? rdU64(A, aMovie.durAt) / aMovie.timescale : rdU32(A, aMovie.durAt) / aMovie.timescale
    );
    if (vMovie.version === 0) {
      wrU32(mvhdBytes, vMovie.durAt - vMvhd.start, Math.min(0xffffffff, Math.round(movieDurSec * vMovie.timescale)));
      wrU32(mvhdBytes, vMovie.nextAt - vMvhd.start, 3);
    }

    /* 音频 trak：track_ID → 2；tkhd 时长换算到新 mvhd 时基 */
    const aTrakBytes = A.slice(aTrak.start, aTrak.start + aTrak.size);
    wrU32(aTrakBytes, aInfo.idAt - aTrak.start, 2);
    if (aInfo.tkhdVersion === 0 && aInfo.tkhdVersion === vInfo.tkhdVersion) {
      const oldDur = rdU32(aTrakBytes, aInfo.durAt - aTrak.start);
      const scaled = oldDur / (aMovie.timescale || 1) * (vMovie.timescale || 1);
      wrU32(aTrakBytes, aInfo.durAt - aTrak.start, Math.min(0xffffffff, Math.round(scaled)));
    }

    /* mvex：视频 trex 原样 + 音频 trex（track_ID → 2） */
    const vTrex = vMvex ? kid(kidsOf(V, vMvex), 'trex') : null;
    const aTrex = aMvex ? kid(kidsOf(A, aMvex), 'trex') : null;
    const vTrexBytes = vTrex ? V.slice(vTrex.start, vTrex.start + vTrex.size) : makeTrex(1);
    if (vTrexBytes.length >= 16) wrU32(vTrexBytes, 12, 1);
    const aTrexBytes = aTrex ? A.slice(aTrex.start, aTrex.start + aTrex.size) : makeTrex(2);
    if (aTrexBytes.length >= 16) wrU32(aTrexBytes, 12, 2);
    const mvexSize = 8 + vTrexBytes.length + aTrexBytes.length;
    const mvexBytes = new Uint8Array(mvexSize);
    wrU32(mvexBytes, 0, mvexSize);
    mvexBytes[4] = 109; mvexBytes[5] = 118; mvexBytes[6] = 101; mvexBytes[7] = 120; // 'mvex'
    mvexBytes.set(vTrexBytes, 8);
    mvexBytes.set(aTrexBytes, 8 + vTrexBytes.length);

    /* moov = mvhd + trak(视频) + trak(音频) + mvex */
    const vTrakBytes = V.slice(vTrak.start, vTrak.start + vTrak.size);
    const moovSize = 8 + mvhdBytes.length + vTrakBytes.length + aTrakBytes.length + mvexSize;
    const moovBytes = new Uint8Array(moovSize);
    wrU32(moovBytes, 0, moovSize);
    moovBytes[4] = 109; moovBytes[5] = 111; moovBytes[6] = 111; moovBytes[7] = 118; // 'moov'
    let cur = 8;
    moovBytes.set(mvhdBytes, cur); cur += mvhdBytes.length;
    moovBytes.set(vTrakBytes, cur); cur += vTrakBytes.length;
    moovBytes.set(aTrakBytes, cur); cur += aTrakBytes.length;
    moovBytes.set(mvexBytes, cur);

    /* ftyp 沿用视频的（dash/iso6/avc1/mp41 一组即可） */
    const ftyp = kid(vTop, 'ftyp');
    const ftypBytes = ftyp ? V.slice(ftyp.start, ftyp.start + ftyp.size) : new Uint8Array(0);

    /* 分片时间线：统一换算成秒后按时间交错 */
    const vFrag = collectFragments(V, vInfo.timescale, movieDurSec);
    const aFrag = collectFragments(A, aInfo.timescale, movieDurSec);
    if (!vFrag.length) throw new Error('视频里没有可用的分片');

    const plan = [];
    let i = 0, j = 0, seq = 1;
    while (i < vFrag.length || j < aFrag.length) {
      const takeVideo = j >= aFrag.length || (i < vFrag.length && vFrag[i].t <= aFrag[j].t);
      if (takeVideo) {
        const f = vFrag[i++];
        plan.push({ src: V, frag: f, track: 1, seq: seq++ });
      } else {
        const f = aFrag[j++];
        plan.push({ src: A, frag: f, track: 2, seq: seq++ });
      }
    }

    let total = ftypBytes.length + moovSize;
    plan.forEach((p) => {
      total += p.frag.moof.size + (p.frag.mdat ? p.frag.mdat.size : 0);
    });

    const out = new Uint8Array(total);
    let off = 0;
    out.set(ftypBytes, off); off += ftypBytes.length;
    out.set(moovBytes, off); off += moovSize;
    plan.forEach((p) => {
      const moof = patchMoof(p.src, p.frag.moof.start, p.frag.moof.size, p.seq, p.track);
      out.set(moof, off); off += moof.length;
      if (p.frag.mdat) {
        out.set(p.src.subarray(p.frag.mdat.start, p.frag.mdat.start + p.frag.mdat.size), off);
        off += p.frag.mdat.size;
      }
    });
    return out;
  }

  /* ---------- WebM（Matroska）直拼：VP9 视频 + Opus 音频，不转码 ---------- */
  const EB = {
    ebml: 0x1a45dfa3, segment: 0x18538067, info: 0x1549a966, tracks: 0x1654ae6b,
    cluster: 0x1f43b675, entry: 0xae, trackNum: 0xd7, timecode: 0xe7,
    simple: 0xa3, block: 0xa1, group: 0xa0, void: 0xec
  };

  function ebmlId(u8, p) {
    const f = u8[p];
    if (!f) return null;
    let len = 0;
    for (let i = 0; i < 8; i++) if (f & (0x80 >> i)) { len = i + 1; break; }
    if (!len) return null;
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + u8[p + i];
    return { v: v, len: len };
  }
  function ebmlSize(u8, p) {
    const f = u8[p];
    if (!f) return null;
    let len = 0;
    for (let i = 0; i < 8; i++) if (f & (0x80 >> i)) { len = i + 1; break; }
    if (!len) return null;
    const mask = 0xff >> len;
    let v = f & mask, allOnes = (f & mask) === mask;
    for (let i = 1; i < len; i++) {
      v = v * 256 + u8[p + i];
      if (u8[p + i] !== 0xff) allOnes = false;
    }
    return { v: v, len: len, unknown: allOnes };
  }
  function ebmlKids(u8, start, end) {
    const out = [];
    let p = start;
    while (p + 2 <= end) {
      const id = ebmlId(u8, p);
      if (!id) break;
      const sz = ebmlSize(u8, p + id.len);
      if (!sz) break;
      const ds = p + id.len + sz.len;
      const de = sz.unknown ? end : Math.min(end, ds + sz.v);
      if (de <= p) break;
      out.push({ id: id.v, start: p, size: de - p, dataStart: ds, dataEnd: de, unknown: !!sz.unknown });
      p = de;
    }
    return out;
  }
  function ebmlUInt(u8, start, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + u8[start + i];
    return v;
  }
  function ebmlSizeBytes(n) {
    let len = 1;
    while (len < 8 && n >= Math.pow(2, 7 * len) - 1) len++;
    const out = new Uint8Array(len);
    let v = n;
    for (let i = len - 1; i >= 0; i--) { out[i] = v & 0xff; v = Math.floor(v / 256); }
    out[0] |= 0x80 >> (len - 1);
    return out;
  }
  function ebmlIdBytes(id) {
    const bytes = [];
    let v = id;
    while (v > 0) { bytes.unshift(v & 0xff); v = Math.floor(v / 256); }
    return new Uint8Array(bytes);
  }
  function ebmlWrap(id, payload) {
    const ib = ebmlIdBytes(id), sb = ebmlSizeBytes(payload.length);
    const out = new Uint8Array(ib.length + sb.length + payload.length);
    out.set(ib, 0); out.set(sb, ib.length); out.set(payload, ib.length + sb.length);
    return out;
  }
  /* Segment 元素头：固定 8 字节长度（Segment id 4 字节 + 8 字节 vint） */
  function ebmlSegHeader(payloadLen) {
    const out = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    let v = payloadLen;
    for (let i = 7; i >= 0; i--) { out[4 + i] = v % 256; v = Math.floor(v / 256); }
    out[4] = 0x01;
    return out;
  }
  function ebmlConcat(arrs) {
    let n = 0;
    arrs.forEach((a) => { n += a.length; });
    const out = new Uint8Array(n);
    let o = 0;
    arrs.forEach((a) => { out.set(a, o); o += a.length; });
    return out;
  }

  /* 把音频 Cluster 里的轨道号 1 → 2（SimpleBlock / BlockGroup>Block，都是 1 字节 vint） */
  function patchWebmCluster(u8, start, end, trackId) {
    const copy = u8.slice(start, end);
    const cluster = ebmlKids(copy, 0, copy.length)[0] || { dataStart: 0, dataEnd: copy.length };
    ebmlKids(copy, cluster.dataStart, cluster.dataEnd).forEach((el) => {
      if (el.id === EB.simple) {
        if (copy[el.dataStart] === 0x81) copy[el.dataStart] = 0x80 | trackId;
      } else if (el.id === EB.group) {
        ebmlKids(copy, el.dataStart, el.dataEnd).forEach((g) => {
          if (g.id === EB.block && copy[g.dataStart] === 0x81) copy[g.dataStart] = 0x80 | trackId;
        });
      }
    });
    return copy;
  }

  /* 合并：VP9 webm + Opus weba → 单个 webm（双轨，簇按时间码交错，样本原样拷贝） */
  function mergeWebm(videoArr, audioArr) {
    const V = new Uint8Array(videoArr), A = new Uint8Array(audioArr);
    const vTop = ebmlKids(V, 0, V.length), aTop = ebmlKids(A, 0, A.length);
    const vEbml = vTop.filter((e) => e.id === EB.ebml)[0];
    const vSeg = vTop.filter((e) => e.id === EB.segment)[0];
    const aSeg = aTop.filter((e) => e.id === EB.segment)[0];
    if (!vEbml || !vSeg || !aSeg) throw new Error('不是 WebM（缺 EBML/Segment）');
    const vKids = ebmlKids(V, vSeg.dataStart, vSeg.dataEnd);
    const aKids = ebmlKids(A, aSeg.dataStart, aSeg.dataEnd);
    const pick = (list, id) => list.filter((e) => e.id === id)[0];
    const info = pick(vKids, EB.info), vTracks = pick(vKids, EB.tracks), aTracks = pick(aKids, EB.tracks);
    if (!info || !vTracks || !aTracks) throw new Error('WebM 缺少 Info/Tracks');
    const vEntry = pick(ebmlKids(V, vTracks.dataStart, vTracks.dataEnd), EB.entry);
    const aEntryEl = pick(ebmlKids(A, aTracks.dataStart, aTracks.dataEnd), EB.entry);
    if (!vEntry || !aEntryEl) throw new Error('WebM 缺少 TrackEntry');

    const aEntry = A.slice(aEntryEl.start, aEntryEl.dataEnd);
    const aEntryKids = ebmlKids(aEntry, aEntryEl.dataStart - aEntryEl.start, aEntry.length);
    const tn = pick(aEntryKids, EB.trackNum);
    if (!tn || tn.dataEnd - tn.dataStart !== 1) throw new Error('音频轨道号异常，暂不支持');
    aEntry[tn.dataStart] = 0x02; // TrackNumber 是普通整数（不是 vint）；块里的轨道号才是 vint 0x82

    const tracksBytes = ebmlWrap(EB.tracks, ebmlConcat([V.slice(vEntry.start, vEntry.dataEnd), aEntry]));
    const infoBytes = V.slice(info.start, info.dataEnd);
    const ebmlBytes = V.slice(vEbml.start, vEbml.dataEnd);

    const clusters = [];
    [{ u8: V, kids: vKids, track: 1 }, { u8: A, kids: aKids, track: 2 }].forEach((side) => {
      side.kids.forEach((el) => {
        if (el.id !== EB.cluster) return;
        const inner = ebmlKids(side.u8, el.dataStart, el.dataEnd);
        const tcEl = pick(inner, EB.timecode);
        const t = tcEl ? ebmlUInt(side.u8, tcEl.dataStart, tcEl.dataEnd - tcEl.dataStart) : 0;
        clusters.push({ u8: side.u8, el: el, t: t, track: side.track });
      });
    });
    if (!clusters.length) throw new Error('WebM 里没有可用的 Cluster');
    clusters.sort((a, b) => (a.t - b.t) || (a.track - b.track));

    const parts = [ebmlBytes, new Uint8Array(0), infoBytes, tracksBytes];
    clusters.forEach((c) => {
      parts.push(c.track === 1 ? c.u8.subarray(c.el.start, c.el.dataEnd)
        : patchWebmCluster(c.u8, c.el.start, c.el.dataEnd, 2));
    });
    /* Segment 大小按实际负载回填（8 字节长度），比未知大小更好兼容 */
    let payload = 0;
    for (let i = 2; i < parts.length; i++) payload += parts[i].length;
    parts[1] = ebmlSegHeader(payload);
    return { parts: parts, duration: 0 };
  }

  const RANGE_CHUNK = 8 * 1024 * 1024;

  function gmBinary(url, headers, onProgress) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        headers: headers || {},
        responseType: 'arraybuffer',
        timeout: 180000,
        onprogress(ev) {
          if (onProgress && ev && ev.loaded) onProgress(ev.loaded, ev.lengthComputable ? ev.total : 0);
        },
        onload(res) {
          const buf = res.response;
          if (res.status >= 200 && res.status < 300 && buf && buf.byteLength) return resolve(buf);
          reject(new Error('HTTP ' + res.status));
        },
        onerror() { reject(new Error('网络中断')); },
        ontimeout() { reject(new Error('超时')); }
      });
    });
  }

  /* googlevideo 的长连接经常被掐断，整段拿不全就用 Range 从断点续传 */
  async function rangeFill(url, out, got, want, report) {
    let tries = 0;
    while (got < want) {
      const start = got;
      const end = Math.min(want, start + RANGE_CHUNK) - 1;
      let bytes = null;
      try {
        bytes = new Uint8Array(await gmBinary(url, { Range: 'bytes=' + start + '-' + end }));
      } catch (e) {
        if (++tries > 4) throw new Error('在 ' + humanMB(start) + ' 处连续重试失败');
        await new Promise((r) => setTimeout(r, 400 * tries));
        continue;
      }
      tries = 0;
      if (!bytes.length) break;
      if (bytes.length > end - start + 1) {
        // 服务端忽略了 Range，直接给了整段
        if (start !== 0) throw new Error('服务器不支持断点续传');
        got = Math.min(bytes.length, want);
        out.set(bytes.subarray(0, got), 0);
        if (report) report(got, want);
        break;
      }
      const n = Math.min(bytes.length, want - got);
      out.set(bytes.subarray(0, n), got);
      got += n;
      if (report) report(got, want);
      if (bytes.length < end - start + 1) break;
    }
    if (got < want) throw new Error('下载不完整（' + humanMB(got) + ' / ' + humanMB(want) + '）');
    return out.buffer;
  }

  async function downloadBuffer(url, onProgress, expected) {
    const want = expected || 0;
    const report = (loaded, total) => { if (onProgress) onProgress(loaded, want || total || 0); };
    try {
      const one = await gmBinary(url, {}, report);
      if (!want || one.byteLength >= want) return one;
      const out = new Uint8Array(want);
      const n = Math.min(one.byteLength, want);
      out.set(new Uint8Array(one).subarray(0, n), 0);
      return rangeFill(url, out, n, want, report);
    } catch (err) {
      if (!want) throw new Error('下载失败（' + (err.message || '网络中断') + '）');
      return rangeFill(url, new Uint8Array(want), 0, want, report);
    }
  }

  function saveBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    anchorDownload(url, filename, false);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function setProg(label, ratio) {
    if (!ui) return;
    if (!label) { ui.prog.hidden = true; return; }
    ui.prog.hidden = false;
    ui.progTxt.textContent = label;
    ui.progBar.style.width = Math.max(0, Math.min(100, Math.round((ratio || 0) * 100))) + '%';
  }

  function humanMB(bytes) { return (bytes / 1048576).toFixed(1) + ' MB'; }

  let merging = false;

  async function mergeVariant(item) {
    if (merging) return;
    const totalBytes = (item.vBytes || 0) + (item.aBytes || 0);
    if (totalBytes > MERGE_MAX_BYTES) {
      showToast('文件太大（约 ' + humanMB(totalBytes) + '），建议分开下载');
      return;
    }
    merging = true;
    setMergingUI(true);
    const label = item.label || '视频';
    const isWebm = item.vExt === 'webm';
    let vL = 0, aL = 0, vW = item.vBytes || 0, aW = item.aBytes || 0;
    const paint = () => {
      const vp = vW ? Math.min(1, vL / vW) : (vL ? 0.5 : 0);
      const ap = aW ? Math.min(1, aL / aW) : (aL ? 0.5 : 0);
      const tot = vW + aW;
      const done = tot ? Math.min(1, (vL + aL) / tot) : Math.min(1, (vp + ap) / 2);
      setProg(label + '：下载中 视频 ' + Math.round(vp * 100) + '% · 音轨 ' + Math.round(ap * 100) + '%（' +
        humanMB(vL + aL) + (tot ? ' / ' + humanMB(tot) : '') + '）', done * 0.85);
    };
    try {
      paint();
      // 视频和音轨同时开始下载
      const both = await Promise.all([
        downloadBuffer(item.videoUrl, (loaded, total) => {
          vL = loaded;
          if (total && !vW) vW = total;
          paint();
        }, item.vBytes),
        downloadBuffer(item.audioUrl, (loaded, total) => {
          aL = loaded;
          if (total && !aW) aW = total;
          paint();
        }, item.aBytes)
      ]);
      const vBuf = both[0], aBuf = both[1];
      setProg(label + '：合并中…', 0.9);
      // 让出主线程一帧，进度提示先画出来
      await new Promise((r) => setTimeout(r, 50));
      const ext = isWebm ? 'webm' : 'mp4';
      let blob;
      let size = 0;
      if (isWebm) {
        const res = mergeWebm(vBuf, aBuf);
        res.parts.forEach((p) => { size += p.length; });
        blob = new Blob(res.parts, { type: 'video/webm' });
      } else {
        const merged = mergeMp4(vBuf, aBuf);
        size = merged.length;
        blob = new Blob([merged], { type: 'video/mp4' });
      }
      setProg(label + '：写出文件…', 0.96);
      const name = safeName(currentTitle || pageTitle()) + '_' + label + '_合并.' + ext;
      saveBlob(name, blob);
      setProg('', 0);
      showToast('已合并：' + name + '（' + humanMB(size) + '）');
    } catch (err) {
      setProg('', 0);
      showToast((err && err.message) || '合并失败');
    } finally {
      merging = false;
      setMergingUI(false);
    }
  }

  function setMergingUI(on) {
    if (!ui) return;
    ui.scroll.querySelectorAll('button.dl').forEach((b) => { b.disabled = !!on; });
  }

  /* ================= 样式 ================= */
  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; margin: 0; padding: 0;
      font-family: -apple-system, "Segoe UI", "Microsoft YaHei", Roboto, sans-serif; }
  .pill {
    position: fixed; right: 16px; bottom: 92px; z-index: 2147483000;
    display: flex; align-items: center; gap: 6px; height: 38px; padding: 0 14px;
    border: 0; border-radius: 999px; cursor: pointer; color: #fff; font-size: 13px; font-weight: 600;
    background: linear-gradient(135deg, #ff2d55, #ff6a3d);
    box-shadow: 0 6px 18px rgba(255, 45, 85, .38);
    transition: transform .15s ease, box-shadow .15s ease, opacity .15s ease;
  }
  .pill:hover { transform: translateY(-2px); box-shadow: 0 10px 24px rgba(255, 45, 85, .5); }
  .pill[hidden] { display: none; }
  .pill .ico { font-size: 14px; line-height: 1; }
  .pill.loading .ico { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .panel {
    position: fixed; right: 16px; bottom: 140px; z-index: 2147483001;
    width: 448px; max-width: calc(100vw - 32px); max-height: 72vh; display: flex; flex-direction: column;
    background: #171717; color: #e9e9e9; border: 1px solid #303030; border-radius: 14px;
    box-shadow: 0 20px 56px rgba(0, 0, 0, .62); overflow: hidden; font-size: 13px;
  }
  .panel[hidden] { display: none; }
  .head { display: flex; align-items: center; gap: 8px; padding: 10px 12px;
          border-bottom: 1px solid #2a2a2a; background: #1d1d1d; font-size: 13px; }
  .head b { font-weight: 700; letter-spacing: .3px; }
  .head .grow { flex: 1; }
  .head .close { border: 0; background: transparent; color: #9a9a9a; font-size: 15px;
                 cursor: pointer; padding: 2px 4px; border-radius: 6px; line-height: 1; }
  .head .close:hover { background: #333; color: #fff; }
  .scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto;
            scrollbar-width: thin; scrollbar-color: #3a3a3a transparent; }
  .scroll::-webkit-scrollbar { width: 8px; }
  .scroll::-webkit-scrollbar-thumb { background: #3a3a3a; border-radius: 8px; }

  .state { padding: 18px 16px; text-align: center; color: #9a9a9a; line-height: 1.7; font-size: 12.5px; }
  .state .err { color: #ff7a7a; }
  .state .btn { margin-top: 12px; }

  .meta { display: flex; gap: 10px; padding: 10px 12px; border-bottom: 1px solid #262626; }
  .meta:empty { display: none; }
  .meta img { width: 96px; height: 54px; object-fit: cover; border-radius: 8px; background: #000; flex: none; }
  .meta .info { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .meta .title { font-size: 12.5px; line-height: 1.4; font-weight: 600; color: #f1f1f1;
                 display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .meta .sub { font-size: 11.5px; color: #8d8d8d; }

  .sec { padding: 8px 12px 2px; font-size: 11px; color: #7d7d7d; letter-spacing: .5px;
         border-top: 1px solid #232323; margin-top: 4px; }
  .subs .sec:first-child, .media .sec:first-child { border-top: 0; margin-top: 0; }

  .tabs { display: flex; gap: 6px; padding: 8px 12px; border-bottom: 1px solid #262626; background: #171717; }
  .tabs .tab { flex: none; height: 26px; padding: 0 13px; border-radius: 8px; cursor: pointer;
               border: 1px solid transparent; background: transparent; color: #9a9a9a; font-size: 12px;
               transition: background .12s, color .12s, border-color .12s; }
  .tabs .tab:hover { color: #fff; background: #232323; }
  .tabs .tab.on { color: #fff; border-color: #3d3d3d; background: #2a2a2a; font-weight: 600; }
  .subs[hidden], .media[hidden] { display: none; }

  .row { display: flex; align-items: center; gap: 5px; padding: 6px 10px; }
  .row:hover { background: #202020; }
  .row .q { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
  .row .q b { font-size: 12.5px; font-weight: 600; color: #f0f0f0;
              overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row .q span { font-size: 11px; color: #868686; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  button.dl {
    flex: none; height: 24px; padding: 0 7px; border-radius: 6px; cursor: pointer;
    border: 1px solid #3d3d3d; background: #2a2a2a; color: #dcdcdc; font-size: 11px;
    transition: background .12s, border-color .12s, color .12s;
  }
  button.dl:hover { background: #353535; border-color: #4d4d4d; color: #fff; }
  button.dl:disabled { opacity: .6; cursor: default; }
  button.dl.primary { background: #ff2d55; border-color: #ff2d55; color: #fff; font-weight: 600; }
  button.dl.primary:hover { background: #ff476b; }
  button.dl.sub { color: #b9d5ff; }
  button.dl.sub:hover { color: #fff; background: #2f3b4d; border-color: #46618a; }
  button.dl.mg { color: #9ce6c0; border-color: #2f5c48; background: #1e3329; padding: 0 7px; }
  button.dl.mg:hover { color: #d6ffe9; background: #29483a; border-color: #3d7a5f; }
  button.cp { flex: none; width: 24px; height: 24px; border-radius: 6px; cursor: pointer;
              border: 1px solid #3d3d3d; background: #232323; color: #8f8f8f; font-size: 12px; }
  button.cp:hover { color: #fff; background: #333; }
  button.more { display: block; width: calc(100% - 24px); margin: 2px 12px 8px; padding: 5px 0;
                border: 1px dashed #3a3a3a; border-radius: 7px; background: transparent;
                color: #9a9a9a; font-size: 11.5px; cursor: pointer; }
  button.more:hover { color: #fff; border-color: #4d4d4d; }

  .note { padding: 4px 12px 10px; font-size: 11.5px; color: #868686; line-height: 1.7; }

  .prog { padding: 7px 12px 8px; border-top: 1px solid #262626; background: #151515; font-size: 11px; color: #b4b4b4; }
  .prog[hidden] { display: none; }
  .prog .bar { height: 3px; border-radius: 2px; background: #2c2c2c; overflow: hidden; margin-bottom: 5px; }
  .prog .bar i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #ff2d55, #ff6a3d); }

  .foot { padding: 8px 12px 10px; border-top: 1px solid #262626; background: #1b1b1b;
          font-size: 11px; color: #7f7f7f; line-height: 1.6; }
  .foot a { color: #ff6b81; text-decoration: none; }
  .foot a:hover { text-decoration: underline; }

  .toast { position: absolute; left: 50%; bottom: 52px; transform: translateX(-50%); z-index: 3;
           background: rgba(0, 0, 0, .86); color: #fff; font-size: 11.5px; padding: 6px 12px;
           border-radius: 999px; opacity: 0; pointer-events: none; white-space: nowrap; }
  .toast.show { opacity: 1; }
  `;

  /* ================= 界面 ================= */
  const HOST_ID = 'ytdl-iiilab-host';
  let ui = null;
  let shownId = null;
  let busy = false;
  let items = [];
  const cache = new Map();

  /* 订阅按钮右侧的内联入口样式（跟随 YouTube 明暗主题） */
  const INLINE_CSS = `
  :host { display: inline-flex; align-items: center; margin-left: 8px; vertical-align: middle; }
  button {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    height: 36px; padding: 0 16px; border: 0; border-radius: 18px; cursor: pointer;
    background: var(--yt-spec-badge-chip-background, rgba(255, 255, 255, .1));
    color: var(--yt-spec-text-primary, #f1f1f1);
    font-family: "Roboto", "Microsoft YaHei", Arial, sans-serif;
    font-size: 14px; font-weight: 500; line-height: 1; white-space: nowrap;
    transition: background .15s ease, transform .1s ease;
  }
  button:hover { background: var(--yt-spec-10-percent-layer, rgba(128, 128, 128, .18)); }
  button:active { transform: scale(.98); }
  svg { width: 18px; height: 18px; flex: none; }
  button.loading svg { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (max-width: 720px) { .txt { display: none; } button { padding: 0 12px; } }
  `;

  const INLINE_ID = 'ytdl-iiilab-inline';
  let inlineHost = null;
  let inlineBtn = null;
  let inlineTxt = null;

  function buildUI() {
    if (ui) return ui;
    const host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<style>' + CSS + '</style>' +
      '<button class="pill" hidden><span class="ico">⬇</span><span class="txt">下载</span></button>' +
      '<div class="panel" hidden>' +
        '<div class="head"><b>下载</b><span class="grow"></span><button class="close" title="关闭">✕</button></div>' +
        '<div class="meta"></div>' +
        '<div class="tabs">' +
          '<button class="tab on" data-tab="media">视频 / 音频</button>' +
          '<button class="tab" data-tab="subs">字幕</button>' +
        '</div>' +
        '<div class="scroll">' +
          '<div class="subs" hidden></div>' +
          '<div class="media"></div>' +
        '</div>' +
        '<div class="prog" hidden><div class="bar"><i></i></div><span class="txt"></span></div>' +
        '<div class="foot"></div>' +
        '<div class="toast"></div>' +
      '</div>';
    document.body.appendChild(host);

    ui = {
      host: host,
      shadow: shadow,
      pill: shadow.querySelector('.pill'),
      pillTxt: shadow.querySelector('.pill .txt'),
      panel: shadow.querySelector('.panel'),
      scroll: shadow.querySelector('.scroll'),
      metaEl: shadow.querySelector('.meta'),
      tabsEl: shadow.querySelector('.tabs'),
      subsEl: shadow.querySelector('.subs'),
      mediaEl: shadow.querySelector('.media'),
      prog: shadow.querySelector('.prog'),
      progBar: shadow.querySelector('.prog .bar i'),
      progTxt: shadow.querySelector('.prog .txt'),
      foot: shadow.querySelector('.foot'),
      toastEl: shadow.querySelector('.toast')
    };

    ui.pill.addEventListener('click', togglePanel);
    shadow.querySelector('.close').addEventListener('click', () => { ui.panel.hidden = true; });

    ui.panel.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button');
      if (!btn) return;
      if (btn.classList.contains('retry')) {
        const id = currentVideoId();
        if (id) { cache.delete(id); load(id); }
        return;
      }
      if (btn.classList.contains('tab')) {
        switchTab(btn.dataset.tab);
        return;
      }
      if (btn.classList.contains('more')) {
        subsExpanded = !subsExpanded;
        ui.subsEl.innerHTML = subsHtml();
        positionPanel();
        return;
      }
      if (btn.classList.contains('sub')) {
        downloadSub(btn, +btn.dataset.sub, btn.dataset.f);
        return;
      }
      if (btn.classList.contains('cp')) {
        const it = items[+btn.dataset.i];
        if (it && it.copyUrl) copyText(it.copyUrl);
        return;
      }
      if (btn.classList.contains('dl')) {
        const it = items[+btn.dataset.i];
        if (!it) return;
        const kind = btn.dataset.k;
        if (kind === 'v') triggerDownload(it.videoUrl, it.videoName);
        if (kind === 'a') triggerDownload(it.audioUrl, it.audioName);
        if (kind === 'm') mergeVariant(it);
        return;
      }
    });

    return ui;
  }

  /* ---------- 订阅按钮右侧的内联入口 ---------- */
  function createInline() {
    if (inlineHost) return;
    inlineHost = document.createElement('div');
    inlineHost.id = INLINE_ID;
    const sr = inlineHost.attachShadow({ mode: 'open' });
    sr.innerHTML =
      '<style>' + INLINE_CSS + '</style>' +
      '<button class="btn" title="解析下载 / 下载字幕（Alt+Shift+D）">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
        'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 4v10" /><path d="m7.5 10.5 4.5 4.5 4.5-4.5" /><path d="M5 19.5h14" /></svg>' +
        '<span class="txt">下载</span>' +
      '</button>';
    inlineBtn = sr.querySelector('button');
    inlineTxt = sr.querySelector('.txt');
    inlineBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      togglePanel();
    });
  }

  function findSubscribeSlot() {
    // YouTube 改版频繁，容器依次兜底
    const rows = document.querySelectorAll(
      'ytd-watch-metadata #top-row, ytd-watch-metadata #above-the-fold, #top-row'
    );
    for (let i = 0; i < rows.length; i++) {
      const sub = rows[i].querySelector('#subscribe-button');
      if (sub && sub.getClientRects().length) return { row: rows[i], sub: sub };
    }
    return null;
  }

  function ensureInline() {
    const slot = findSubscribeSlot();
    if (!slot) return false;
    createInline();
    if (inlineHost.parentElement !== slot.row || inlineHost.previousElementSibling !== slot.sub) {
      slot.sub.after(inlineHost);
    }
    return true;
  }

  function ensureInlineIfNeeded() {
    if (!currentVideoId()) return;
    if (inlineHost && inlineHost.isConnected && inlineHost.parentElement &&
        inlineHost.parentElement.id === 'top-row') return;
    const ok = ensureInline();
    if (ui) ui.pill.hidden = ok; // 注入不成（布局改版、移动版等）就退回悬浮球
  }

  /* ---------- 面板定位 ---------- */
  function positionPanel() {
    if (!ui || ui.panel.hidden) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(448, vw - 32);
    const btn = inlineHost && inlineHost.isConnected ? inlineHost.getBoundingClientRect() : null;
    if (btn && btn.width > 0 && btn.bottom > 0 && btn.top < vh) {
      const left = Math.round(Math.min(Math.max(8, btn.left), Math.max(8, vw - width - 8)));
      const roomBelow = vh - btn.bottom - 16;
      const roomAbove = btn.top - 16;
      ui.panel.style.left = left + 'px';
      ui.panel.style.right = 'auto';
      ui.panel.style.width = width + 'px';
      if (roomBelow < 320 && roomAbove > roomBelow) {
        // 按钮贴近视口底部时改向上展开
        ui.panel.style.top = 'auto';
        ui.panel.style.bottom = Math.round(vh - btn.top + 8) + 'px';
        ui.panel.style.maxHeight = Math.round(Math.max(220, Math.min(vh * 0.72, roomAbove))) + 'px';
      } else {
        const top = Math.round(btn.bottom + 8);
        ui.panel.style.top = top + 'px';
        ui.panel.style.bottom = 'auto';
        ui.panel.style.maxHeight = Math.round(Math.max(220, Math.min(vh * 0.72, vh - top - 16))) + 'px';
      }
    } else {
      ui.panel.style.left = 'auto';
      ui.panel.style.top = 'auto';
      ui.panel.style.right = '16px';
      ui.panel.style.bottom = '140px';
      ui.panel.style.width = width + 'px';
      ui.panel.style.maxHeight = '72vh';
    }
  }

  let activeTab = 'media';
  function switchTab(name) {
    if (!ui) return;
    activeTab = name === 'subs' ? 'subs' : 'media';
    ui.subsEl.hidden = activeTab !== 'subs';
    ui.mediaEl.hidden = activeTab !== 'media';
    if (ui.tabsEl) {
      ui.tabsEl.querySelectorAll('.tab').forEach((b) => {
        b.classList.toggle('on', b.dataset.tab === activeTab);
      });
    }
    positionPanel();
  }

  function markSubsTab(empty) {
    if (!ui || !ui.tabsEl) return;
    const b = ui.tabsEl.querySelector('.tab[data-tab="subs"]');
    if (b) b.textContent = empty ? '字幕（无）' : '字幕';
  }

  function openPanel() {
    if (!ui) buildUI();
    ui.panel.hidden = false;
    positionPanel();
  }

  function togglePanel() {
    if (!ui) buildUI();
    if (!ui.panel.hidden) { ui.panel.hidden = true; return; }
    const id = currentVideoId();
    if (id) load(id);
  }

  function showToast(text) {
    if (!ui) return;
    const el = ui.toastEl;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove('show'), 1900);
  }

  function copyText(text) {
    const done = () => showToast('直链已复制');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopyText(text, done));
    } else {
      fallbackCopyText(text, done);
    }
  }

  function fallbackCopyText(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { showToast('复制失败，请手动选择'); }
    ta.remove();
  }

  function setBusy(state, text) {
    if (!ui) return;
    busy = state;
    const label = text || (state ? '解析中' : '下载');
    ui.pill.classList.toggle('loading', state);
    ui.pillTxt.textContent = label;
    if (inlineBtn) {
      inlineBtn.classList.toggle('loading', state);
      if (inlineTxt) inlineTxt.textContent = label;
    }
  }

  /* ================= 渲染 ================= */
  function renderMeta(id, data, state) {
    const medias = (data && data.medias) || [];
    const video = medias.find((m) => m.media_type === 'video') || {};
    const title = (data && data.title) || currentTitle || pageTitle();
    currentTitle = title;
    const dur = video.duration || pageDuration();
    const count = ((video.variants && video.variants.length) || (video.formats && video.formats.length) || 0);
    const tail = state === 'error' ? '直链解析失败'
      : state === 'pending' ? '正在解析视频直链…'
      : (count ? count + ' 个清晰度' : '无可用直链');
    const thumb = video.preview_url || ('https://i.ytimg.com/vi/' + id + '/mqdefault.jpg');
    ui.metaEl.innerHTML =
      '<img src="' + escapeHtml(thumb) + '" referrerpolicy="no-referrer" alt="">' +
      '<div class="info">' +
        '<div class="title">' + escapeHtml(title) + '</div>' +
        '<div class="sub">' + (dur ? fmtDur(dur) + ' · ' : '') + escapeHtml(tail) + '</div>' +
      '</div>';
  }

  function formatsHtml(data, id) {
    const medias = data.medias || [];
    const video = medias.find((m) => m.media_type === 'video') || {};
    const audio = medias.find((m) => m.media_type === 'audio');
    const variants = (video.variants && video.variants.length ? video.variants : video.formats) || [];
    const base = safeName((data && data.title) || pageTitle());

    items = [];

    // 含音轨的合并流（站方默认直下那一条）
    if (video.resource_url) {
      items.push({
        label: '360p 含音轨（默认直下）',
        sub: 'mp4 · 可直接播放',
        videoUrl: video.resource_url,
        videoName: base + '_360p_with_audio.mp4',
        copyUrl: video.resource_url,
        primary: true
      });
    }

    const sorted = variants.slice().sort((a, b) => (b.quality || 0) - (a.quality || 0));
    sorted.forEach((v) => {
      const label = v.quality_label || (v.quality ? v.quality + 'p' : '未知');
      const ext = (v.video_ext || 'mp4').toLowerCase();
      const aext = (v.audio_ext || '').toLowerCase();
      const bits = [ext, (v.video_codec || '').toUpperCase(), v.fps ? v.fps + 'fps' : '', fmtSize(v.video_filesize)]
        .filter(Boolean).join(' · ');
      const mergeable = !!(v.video_url && v.audio_url) &&
        ((ext === 'mp4' && (aext === 'm4a' || aext === 'mp4' || aext === '')) ||
          (ext === 'webm' && (aext === 'weba' || aext === 'webm')));
      items.push({
        label: label,
        sub: bits + (v.audio_url ? '' : ' · 无音轨'),
        videoUrl: v.video_url,
        videoName: base + '_' + label + '.' + ext,
        audioUrl: v.audio_url,
        audioName: base + '_' + label + '_audio.' + guessAudioExt(v),
        copyUrl: v.video_url,
        merge: mergeable,
        vExt: ext,
        vBytes: v.video_filesize || 0,
        aBytes: v.audio_filesize || 0
      });
    });

    if (audio && audio.resource_url) {
      const aSize = fmtSize(audio.video_filesize || audio.filesize || 0);
      items.push({
        label: '仅音频（m4a）',
        sub: 'audio' + (aSize ? ' · ' + aSize : ''),
        audioUrl: audio.resource_url,
        audioName: base + '_audio.m4a',
        copyUrl: audio.resource_url,
        audioOnly: true
      });
    }

    const rows = items.map((it, i) => {
      const btns = [];
      if (it.audioOnly) {
        btns.push('<button class="dl primary" data-i="' + i + '" data-k="a">下载</button>');
      } else if (it.primary) {
        btns.push('<button class="dl primary" data-i="' + i + '" data-k="v">下载</button>');
      } else {
        btns.push('<button class="dl" data-i="' + i + '" data-k="v">视频</button>');
        if (it.audioUrl) btns.push('<button class="dl" data-i="' + i + '" data-k="a">音频</button>');
        if (it.merge) {
          const tip = it.vExt === 'webm'
            ? '在浏览器里把 VP9 视频+Opus 音轨合成一个 webm（不转码、不上传，音视频同时下载）'
            : '在浏览器里把 h264 视频+AAC 音轨合成一个 mp4（不转码、不上传，音视频同时下载）';
          btns.push('<button class="dl mg" data-i="' + i + '" data-k="m" title="' + tip + '">合并下载</button>');
        }
      }
      btns.push('<button class="cp" data-i="' + i + '" title="复制直链">⧉</button>');
      return '<div class="row"><div class="q"><b>' + escapeHtml(it.label) + '</b><span>' + escapeHtml(it.sub) + '</span></div>'
        + btns.join('') + '</div>';
    }).join('');

    return '<div class="sec">分轨可各自下载；点「合并下载」在浏览器里合成带音轨的单个文件</div>' + rows;
  }

  function renderAll(data, id) {
    renderMeta(id, data, 'ok');
    ui.mediaEl.innerHTML = formatsHtml(data, id);
    ui.foot.innerHTML =
      '视频直链由 iiiLab 解析，约 6 小时有效；字幕取自 YouTube 原生字幕轨，纯个人备份用途。' +
      '<br><a href="https://youtube.iiilab.com/?url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id) +
      '" target="_blank" rel="noreferrer">在 iiiLab 网页打开</a>';
    positionPanel();
  }

  function showLoading() {
    openPanel();
    ui.mediaEl.innerHTML = '<div class="state">正在解析视频直链…<br>（长视频可能要等几十秒，字幕不受影响）</div>';
    ui.foot.innerHTML = '';
    positionPanel();
  }

  function showError(msg, id) {
    openPanel();
    renderMeta(id, null, 'error');
    const url = 'https://youtube.iiilab.com/?url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id);
    ui.mediaEl.innerHTML =
      '<div class="state"><div class="err">' + escapeHtml(msg) + '</div>' +
      '<button class="dl primary btn retry">重试</button></div>';
    ui.foot.innerHTML = '直链解析不通时可以跳到原站：<a href="' + url + '" target="_blank" rel="noreferrer">在 iiiLab 打开</a>';
    positionPanel();
  }

  /* ================= 面板加载流程 ================= */
  async function load(id) {
    buildUI();
    if (busy) return;
    shownId = id;
    openPanel();

    // 字幕是本地读取（YouTube 自带字幕轨），先渲染，不等直链解析
    renderMeta(id, null, 'pending');
    switchTab('media');
    markSubsTab(false);
    subsExpanded = false;
    ui.subsEl.innerHTML = '<div class="note">正在读取字幕轨…</div>';
    loadSubs(id).then(() => {
      if (shownId !== id) return;
      markSubsTab(!subs.length);
      ui.subsEl.innerHTML = subsHtml();
      positionPanel();
    });

    const cached = cache.get(id);
    if (cached && Date.now() - cached.at < CACHE_TTL) {
      setBusy(false);
      renderAll(cached.data, id);
      return;
    }

    setBusy(true, '解析中');
    showLoading();
    try {
      const data = await extract('https://www.youtube.com/watch?v=' + id);
      cache.set(id, { at: Date.now(), data: data });
      if (currentVideoId() !== id) return; // 解析期间切换了视频
      renderAll(data, id);
    } catch (err) {
      if (currentVideoId() !== id) return;
      showError(err && err.message ? err.message : '解析失败', id);
    } finally {
      setBusy(false);
    }
  }

  /* ================= 页面同步 ================= */
  let lastUrl = location.href;

  function syncEntry() {
    if (!ui) buildUI();
    const id = currentVideoId();
    const inlineOK = id ? ensureInline() : false;
    ui.pill.hidden = !id || inlineOK; // 按钮已经注入到订阅按钮旁时，隐藏悬浮球
    if (!id) {
      ui.panel.hidden = true;
      shownId = null;
      return;
    }
    if (id !== shownId && !ui.panel.hidden) load(id); // 面板开着时跟随视频切换
  }

  function onNavigate() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    syncEntry();
  }

  function boot() {
    if (!document.body) {
      setTimeout(boot, 300);
      return;
    }
    buildUI();
    syncEntry();
    document.addEventListener('yt-navigate-finish', () => { setTimeout(syncEntry, 400); });
    document.addEventListener('yt-page-data-updated', () => { setTimeout(syncEntry, 400); });
    setInterval(onNavigate, 1200);
    setInterval(ensureInlineIfNeeded, 1500);

    const toPanel = () => { if (ui && !ui.panel.hidden) positionPanel(); };
    window.addEventListener('resize', toPanel, { passive: true });
    window.addEventListener('scroll', () => {
      if (!ui || ui.panel.hidden) return;
      if (positionPanel._raf) return;
      positionPanel._raf = requestAnimationFrame(() => { positionPanel._raf = 0; positionPanel(); });
    }, { passive: true, capture: true });

    window.addEventListener('keydown', (ev) => {
      if (ev.altKey && ev.shiftKey && (ev.key === 'D' || ev.key === 'd')) {
        ev.preventDefault();
        togglePanel();
        return;
      }
      if (ev.key === 'Escape' && ui && !ui.panel.hidden) ui.panel.hidden = true;
    }, true);

    // 点击面板外任意位置收起
    document.addEventListener('click', (ev) => {
      if (!ui || ui.panel.hidden) return;
      const path = ev.composedPath ? ev.composedPath() : [];
      if (path.indexOf(ui.host) !== -1) return;
      if (inlineHost && path.indexOf(inlineHost) !== -1) return;
      ui.panel.hidden = true;
    }, true);
  }

  boot();
})();
