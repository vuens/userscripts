// ==UserScript==
// @name         百度统计 URL 解码（百分号编码 → 中文）
// @name:zh-CN   百度统计 URL 解码
// @namespace    doubao/baidu-tongji-url-decoder
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/vuens/userscripts/main/baidu-tongji-url-decoder.user.js
// @downloadURL  https://raw.githubusercontent.com/vuens/userscripts/main/baidu-tongji-url-decoder.user.js
// @description  在百度统计各报表里自动把 %E4%BA%91%E8%AE%A1%E7%AE%97 这类百分号编码的链接还原成中文，鼠标悬停可看原始 URL
// @author       Doubao
// @match        https://tongji.baidu.com/*
// @match        http://tongji.baidu.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  if (window.__tjUrlDecoded) return;
  window.__tjUrlDecoded = true;

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'CODE', 'PRE']);
  const PCT = /%[0-9A-Fa-f]{2}/;

  // 把一段文本里的百分号编码还原；解不动的片段原样保留（被截断的 URL 常出现半截序列）
  function decodeText(text) {
    if (!text || text.indexOf('%') < 0) return null;
    if (!PCT.test(text)) return null;
    let out = text;
    try {
      out = decodeURIComponent(text);
    } catch (e) {
      out = text.replace(/(?:%[0-9A-Fa-f]{2})+/g, function (m) {
        try { return decodeURIComponent(m); } catch (e2) { return m; }
      });
    }
    if (out === text) return null;
    // 只接受解码后更“像链接/中文”的结果，避免把 %20 之类误改到普通文案
    if (!/^[\s]*https?:\/\//i.test(text) && !/[\u4e00-\u9fa5]/.test(out)) return null;
    return out;
  }

  function handleTextNode(node) {
    const raw = node.nodeValue;
    const decoded = decodeText(raw);
    if (!decoded) return;
    // 记住原文，便于还原与悬停查看
    node.__tjRaw = raw;
    node.nodeValue = decoded;

    const p = node.parentElement;
    if (p && !p.getAttribute('data-tj-title')) {
      const t = (raw || '').trim();
      if (/^https?:\/\//i.test(t) && !p.getAttribute('title')) {
        p.setAttribute('title', t);
        p.setAttribute('data-tj-title', '1');
      }
    }
  }

  function collectTextNodes(root) {
    const out = [];
    if (!root) return out;
    if (root.nodeType === Node.TEXT_NODE) {
      if (root.nodeValue && root.nodeValue.indexOf('%') >= 0) out.push(root);
      return out;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return out;
    if (SKIP_TAGS.has(root.tagName)) return out;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const v = node.nodeValue;
        if (!v || v.indexOf('%') < 0) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p || SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let n;
    while ((n = walker.nextNode())) out.push(n);
    return out;
  }

  function run(root) {
    let nodes;
    try { nodes = collectTextNodes(root || document.body); } catch (e) { return; }
    for (const node of nodes) {
      if (!node.isConnected) continue;
      try { handleTextNode(node); } catch (e) { /* 单个节点失败不影响其它 */ }
    }
  }

  // 百度统计的报表是异步渲染的，攒 250ms 统一处理一批
  let timer = null;
  let pending = new Set();

  function schedule(node) {
    pending.add(node);
    if (timer) return;
    timer = setTimeout(flush, 250);
  }

  function flush() {
    timer = null;
    const batch = pending;
    pending = new Set();
    const roots = new Set();
    batch.forEach(function (n) {
      const el = n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement;
      if (el && el.isConnected) roots.add(el);
    });
    if (!roots.size) roots.add(document.body);
    roots.forEach(function (el) { run(el); });
  }

  run(document.body);

  const mo = new MutationObserver(function (records) {
    for (const r of records) {
      if (r.type === 'childList') {
        r.addedNodes.forEach(function (n) { schedule(n); });
      } else if (r.type === 'characterData') {
        schedule(r.target);
      }
    }
  });

  function startObserve() {
    if (!document.body) return;
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  if (document.body) startObserve();
  else document.addEventListener('DOMContentLoaded', startObserve, { once: true });

  // 报表切换路由时补扫一次
  let lastUrl = location.href;
  setInterval(function () {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    setTimeout(function () { run(document.body); }, 400);
  }, 1000);
})();
