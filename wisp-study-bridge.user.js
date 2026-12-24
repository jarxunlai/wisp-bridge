// ==UserScript==
// @name         Wisp Study 内网全文与附件助手
// @namespace    https://github.com/jarxunlai/wisp-bridge
// @homepageURL  https://github.com/jarxunlai/wisp-bridge
// @version      0.6.1
// @description  在期刊与微信公众号页面复用浏览器会话，一键将正文（PDF / 结构化 Markdown）、补充材料（Supplement / 副表）、推文配图与同行评议（Peer Review）送入本地 Wisp Study 文献库
// @author       Wisp Study Local Bridge
// @match        *://*/*
// @updateURL    http://127.0.0.1:19421/wisp-study-bridge.user.js
// @downloadURL  http://127.0.0.1:19421/wisp-study-bridge.user.js
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @connect      sciencedirect.com
// @connect      sciencedirectassets.com
// @connect      els-cdn.com
// @connect      cmghjournal.org
// @connect      gastrojournal.org
// @connect      cghjournal.org
// @connect      cell.com
// @connect      thelancet.com
// @connect      nature.com
// @connect      springer.com
// @connect      springernature.com
// @connect      biomedcentral.com
// @connect      wiley.com
// @connect      ncbi.nlm.nih.gov
// @connect      nih.gov
// @connect      oup.com
// @connect      silverchair.com
// @connect      silverchair-cdn.com
// @connect      highwirepress.com
// @connect      cloudfront.net
// @connect      amazonaws.com
// @connect      biorxiv.org
// @connect      medrxiv.org
// @connect      arxiv.org
// @connect      elifesciences.org
// @connect      embopress.org
// @connect      nejm.org
// @connect      jamanetwork.com
// @connect      bmj.com
// @connect      science.org
// @connect      pnas.org
// @connect      frontiersin.org
// @connect      mdpi.com
// @connect      plos.org
// @connect      acs.org
// @connect      ahajournals.org
// @connect      aacrjournals.org
// @connect      ashpublications.org
// @connect      tandfonline.com
// @connect      sagepub.com
// @connect      karger.com
// @connect      europepmc.org
// @connect      mp.weixin.qq.com
// @connect      mmbiz.qpic.cn
// @connect      qpic.cn
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const SCRIPT_VERSION = '0.6.1';
  const BRIDGE_BASE = 'http://127.0.0.1:19421';
  const BRIDGE_HEADER = 'wisp-local-v1';

  const SCHOLARLY_HOSTS = [
    'pubmed.ncbi.nlm.nih.gov', 'pmc.ncbi.nlm.nih.gov', 'ncbi.nlm.nih.gov',
    'sciencedirect.com', 'sciencedirectassets.com', 'gastrojournal.org', 'cmghjournal.org', 'cghjournal.org', 'cell.com', 'thelancet.com', 'els-cdn.com',
    'nature.com', 'springer.com', 'biomedcentral.com',
    'wiley.com', 'acs.org', 'oup.com', 'silverchair.com', 'silverchair-cdn.com', 'frontiersin.org', 'mdpi.com', 'plos.org',
    'biorxiv.org', 'medrxiv.org', 'arxiv.org', 'elifesciences.org', 'embopress.org',
    'nejm.org', 'jamanetwork.com', 'bmj.com', 'science.org', 'pnas.org',
    'ahajournals.org', 'aacrjournals.org', 'ashpublications.org', 'tandfonline.com',
    'sagepub.com', 'karger.com', 'europepmc.org'
  ];

  function metaContent(names) {
    for (const n of names) {
      const el = document.querySelector(`meta[name="${n}" i], meta[property="${n}" i]`);
      if (el && el.content && el.content.trim()) return el.content.trim();
    }
    return '';
  }

  function metaAll(names) {
    const out = [];
    for (const n of names) {
      document.querySelectorAll(`meta[name="${n}" i], meta[property="${n}" i]`).forEach(el => {
        if (el.content && el.content.trim()) out.push(el.content.trim());
      });
    }
    return out;
  }

  function extractDoiFromText(str) {
    if (!str) return '';
    const decoded = (() => { try { return decodeURIComponent(str); } catch { return str; } })();
    const m = decoded.match(/\b(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)/i);
    if (!m) return '';
    return m[1]
      .replace(/\/(?:MediaObjects|attachment|suppl_file)\/.*$/i, '')
      .replace(/(\/(full|abstract|pdf|epdf|pdfdirect|pdfft|supplementary|html|meta|summary))+$/i, '')
      .replace(/\.(pdf|html|full)$/i, '')
      .replace(/[.,;)\]]+$/, '');
  }

  function extractAllDoisFromText(str, maxCount) {
    if (!str) return [];
    const lim = maxCount || 8;
    const out = [];
    const seen = new Set();
    const re = /\b(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)/gi;
    let m;
    while ((m = re.exec(str)) !== null) {
      const clean = m[1]
        .replace(/(\/(full|abstract|pdf|epdf|pdfdirect|pdfft|supplementary|html|meta|summary))+$/i, '')
        .replace(/\.(pdf|html|full)$/i, '')
        .replace(/[.,;)\]]+$/, '');
      const key = clean.toLowerCase();
      if (clean && !seen.has(key)) {
        seen.add(key);
        out.push(clean);
        if (out.length >= lim) break;
      }
    }
    return out;
  }

  function isWechatArticlePage() {
    if (window.top !== window.self) return false;
    if (location.hostname !== 'mp.weixin.qq.com') return false;
    if (/^\/cgi-bin\//i.test(location.pathname)) return false;
    const hasArticleDom = !!document.querySelector('#js_content, #js_image_content, #activity-name, .rich_media_title');
    if (document.querySelector('.weui-msg') && !hasArticleDom) return false;
    if (/^\/(s|mp\/appmsg\/show)(\/|$|\?)/i.test(location.pathname + location.search)) return true;
    return hasArticleDom;
  }

  function cleanWechatUrl(rawUrl) {
    try {
      const u = new URL(rawUrl || location.href, location.href);
      if (u.hostname !== 'mp.weixin.qq.com') return u.href;
      u.hash = '';
      if (/^\/s\/[A-Za-z0-9_-]+/.test(u.pathname)) {
        u.search = '';
        return u.href;
      }
      const keep = new Set(['__biz', 'mid', 'idx', 'sn']);
      for (const k of Array.from(u.searchParams.keys())) {
        if (!keep.has(k)) u.searchParams.delete(k);
      }
      return u.href;
    } catch {
      return String(rawUrl || location.href).split('#')[0];
    }
  }

  function decodeJsEscapes(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&nbsp;/gi, ' ')
      .trim();
  }

  function formatEpochLocal(sec) {
    const d = new Date(sec * 1000);
    if (Number.isNaN(d.getTime())) return { dateStr: '', year: null };
    const pad = n => String(n).padStart(2, '0');
    const y = d.getFullYear();
    return {
      dateStr: `${y}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
      year: y
    };
  }

  function extractWechatScriptInfo() {
    let ctEpoch = 0;
    let msgSourceUrl = '';
    let scriptNickname = '';
    const scripts = document.querySelectorAll('script:not([src])');
    for (const sc of scripts) {
      const txt = sc.textContent || '';
      if (!ctEpoch) {
        const mCt = txt.match(/\b(?:var\s+ct|create_time|ori_create_time)\s*[:=]\s*["']?(\d{10})\b/);
        if (mCt) ctEpoch = parseInt(mCt[1], 10);
      }
      if (!msgSourceUrl) {
        const mSrc = txt.match(/\bmsg_source_url\s*[:=]\s*["']([^"']+)["']/);
        if (mSrc) {
          const cand = decodeJsEscapes(mSrc[1]);
          if (/^https?:\/\//i.test(cand)) msgSourceUrl = cand;
        }
      }
      if (!scriptNickname) {
        const mNick = txt.match(/\bnickname\s*[:=]\s*(?:htmlDecode\()?\s*["']([^"'<>]{1,60})["']/);
        if (mNick) scriptNickname = decodeJsEscapes(mNick[1]);
      }
      if (ctEpoch && msgSourceUrl && scriptNickname) break;
    }
    return { ctEpoch, msgSourceUrl, scriptNickname };
  }

  function extractWechatPublishDate(ctEpoch) {
    const pubEl = document.querySelector('#publish_time, em.rich_media_meta_text#publish_time, #post-date');
    const raw = pubEl ? pubEl.textContent.replace(/\s+/g, ' ').trim() : '';
    const mFull = raw.match(/\b(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?(?:\s+(\d{1,2}:\d{2}))?/);
    if (mFull) {
      const y = parseInt(mFull[1], 10);
      const mo = String(mFull[2]).padStart(2, '0');
      const da = String(mFull[3]).padStart(2, '0');
      const hm = mFull[4] ? ` ${mFull[4]}` : '';
      return { dateStr: `${y}-${mo}-${da}${hm}`, year: y };
    }
    if (ctEpoch > 1000000000) {
      return formatEpochLocal(ctEpoch);
    }
    if (raw) {
      const now = Date.now();
      let offsetDays = null;
      if (/^今天/.test(raw) || /^\d{1,2}:\d{2}$/.test(raw)) offsetDays = 0;
      else if (/^昨天/.test(raw)) offsetDays = 1;
      else if (/^前天/.test(raw)) offsetDays = 2;
      else {
        const mAgo = raw.match(/^(\d+)\s*天前/);
        if (mAgo) offsetDays = parseInt(mAgo[1], 10);
      }
      if (offsetDays !== null) {
        const d = new Date(now - offsetDays * 86400000);
        const pad = n => String(n).padStart(2, '0');
        return { dateStr: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, year: d.getFullYear() };
      }
    }
    return { dateStr: '', year: null };
  }

  function inferWechatImgExt(imgUrl, imgEl) {
    if (imgEl) {
      const dt = (imgEl.getAttribute('data-type') || '').toLowerCase();
      if (/^(png|gif|webp)$/.test(dt)) return dt;
      if (/^jpe?g$/.test(dt)) return 'jpg';
    }
    try {
      const u = new URL(imgUrl, location.href);
      const fmt = (u.searchParams.get('wx_fmt') || '').toLowerCase();
      if (/^(png|gif|webp)$/.test(fmt)) return fmt;
      if (/^jpe?g$/.test(fmt)) return 'jpg';
      const m = u.pathname.match(/mmbiz_(png|jpg|jpeg|gif|webp)\b/i) || u.pathname.match(/\.(png|jpe?g|gif|webp)$/i);
      if (m) return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    } catch {}
    return 'jpg';
  }

  function isSubstantiveWechatImg(imgEl, resolvedUrl) {
    if (!resolvedUrl || !/^https?:\/\//i.test(resolvedUrl)) return false;
    if (/res\.wx\.qq\.com|\/mpres\/|wx_emoji|mp_emotion_icon/i.test(resolvedUrl)) return false;
    if (imgEl) {
      const cls = `${imgEl.className || ''} ${imgEl.id || ''}`;
      if (/wx_emoji|emotion|avatar|qr_code_pc|profile/i.test(cls)) return false;
      const dw = parseInt(imgEl.getAttribute('data-w') || imgEl.getAttribute('width') || '0', 10);
      if (dw > 0 && dw < 64) return false;
      const nw = imgEl.naturalWidth || 0;
      const nh = imgEl.naturalHeight || 0;
      if (nw > 0 && nw < 64 && nh > 0 && nh < 64) return false;
    }
    return true;
  }

  function extractWechatCodeBlock(preRoot) {
    const preEl = preRoot.tagName === 'PRE' ? preRoot : (preRoot.querySelector('pre') || preRoot);
    let lang = (preEl.getAttribute('data-lang') || '').trim().toLowerCase();
    if (!lang) {
      const codeChild = preEl.querySelector('code[class]');
      const cls = `${preEl.className || ''} ${codeChild ? codeChild.className : ''}`;
      const mLang = cls.match(/\b(?:language|lang)-([a-z0-9+#_-]+)/i);
      if (mLang) lang = mLang[1].toLowerCase();
    }
    if (lang === ' plain' || lang === 'text' || lang === 'plaintext') lang = '';

    const clone = preEl.cloneNode(true);
    clone.querySelectorAll('.code-snippet__line-index, ul.code-snippet__line-index').forEach(n => n.remove());
    const outerSpans = clone.querySelectorAll('.code-snippet_outer');
    let rawCode = '';
    if (outerSpans.length > 0) {
      rawCode = Array.from(outerSpans).map(sp => {
        sp.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
        return sp.textContent || '';
      }).join('\n');
    } else {
      clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
      clone.querySelectorAll('p, div, li').forEach(blk => blk.append('\n'));
      rawCode = clone.textContent || '';
    }
    const cleanCode = rawCode
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200b\ufeff]/g, '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map(l => l.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/^\n+|\n+$/g, '');
    if (!cleanCode) return '';
    const fence = cleanCode.includes('```') ? '````' : '```';
    return `\n\n${fence}${lang}\n${cleanCode}\n${fence}\n\n`;
  }

  function extractWechatTable(tableEl) {
    const rows = [];
    tableEl.querySelectorAll('tr').forEach(tr => {
      const cells = [];
      tr.querySelectorAll('th, td').forEach(cell => {
        const txt = (cell.textContent || '')
          .replace(/\u00a0/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/\|/g, '\\|');
        cells.push(txt);
      });
      if (cells.some(Boolean)) rows.push(cells);
    });
    if (!rows.length) return '';
    const colCount = Math.max(...rows.map(r => r.length));
    if (colCount === 0) return '';
    const padRow = r => {
      const copy = r.slice();
      while (copy.length < colCount) copy.push('');
      return `| ${copy.join(' | ')} |`;
    };
    const out = [padRow(rows[0]), `| ${Array(colCount).fill('---').join(' | ')} |`];
    for (let i = 1; i < rows.length; i++) out.push(padRow(rows[i]));
    return `\n\n${out.join('\n')}\n\n`;
  }

  function parseWechatArticleDom() {
    const figures = [];
    const seenFigUrls = new Set();

    const registerFigure = (rawUrl, imgEl, altHint) => {
      let resolved = '';
      try { resolved = new URL(rawUrl, location.href).href; } catch { return null; }
      if (!isSubstantiveWechatImg(imgEl, resolved)) return null;
      const dedupe = resolved.split('#')[0];
      if (seenFigUrls.has(dedupe)) {
        return figures.find(f => f.url.split('#')[0] === dedupe) || null;
      }
      seenFigUrls.add(dedupe);
      const idx = figures.length + 1;
      const ext = inferWechatImgExt(resolved, imgEl);
      let caption = String(altHint || (imgEl && imgEl.getAttribute('alt')) || '').replace(/\s+/g, ' ').trim();
      if (/^(图片|image|img|photo|null|undefined|\d+)$/i.test(caption)) caption = '';
      if (!caption && imgEl) {
        const nextEl = imgEl.closest('figure')
          ? imgEl.closest('figure').querySelector('figcaption')
          : (imgEl.parentElement && imgEl.parentElement.nextElementSibling);
        if (nextEl) {
          const cand = (nextEl.textContent || '').replace(/\s+/g, ' ').trim();
          if (cand.length >= 2 && cand.length <= 70 && /^(图\s*\d|fig(ure)?\.?\s*\d|▲|△|注[:：])/i.test(cand)) {
            caption = cand;
          }
        }
      }
      const figObj = {
        index: idx,
        url: resolved,
        ext,
        caption,
        fileName: `fig-${String(idx).padStart(2, '0')}.${ext}`,
        label: caption ? `配图 ${idx} · ${truncateLabel(caption, 36)}` : `配图 ${idx}.${ext}`
      };
      figures.push(figObj);
      return figObj;
    };

    const isHiddenNode = el => {
      const style = (el.getAttribute('style') || '').toLowerCase();
      if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(style)) return true;
      if (el.getAttribute('aria-hidden') === 'true' && !el.hasAttribute('data-formula') && !el.querySelector('[data-formula]')) return true;
      return false;
    };

    const BLOCK_TAGS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'FIGURE', 'FIGCAPTION', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'PRE', 'TABLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR']);

    const hasBlockChild = el => {
      for (const ch of el.children) {
        if (BLOCK_TAGS.has(ch.tagName)) {
          const st = (ch.getAttribute('style') || '').toLowerCase();
          if (!/display\s*:\s*inline/.test(st)) return true;
        }
      }
      return false;
    };

    const walk = (node, listDepth) => {
      if (!node) return '';
      if (node.nodeType === Node.TEXT_NODE) {
        return (node.nodeValue || '').replace(/\u00a0/g, ' ').replace(/[\u200b\ufeff]/g, '');
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';

      const el = node;
      const tag = el.tagName.toUpperCase();
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'MPPROFILE', 'MP-COMMON-PROFILE', 'MPVOICE', 'IFRAME'].includes(tag)) return '';
      if (el.classList && (el.classList.contains('code-snippet__line-index') || el.classList.contains('js_darkmode__0'))) return '';
      if (isHiddenNode(el)) return '';

      const formula = el.getAttribute('data-formula') || el.getAttribute('formula');
      if (formula && formula.trim()) {
        const fClean = formula.trim();
        const isBlockEq = tag === 'SECTION' || tag === 'DIV' || el.classList.contains('block-equation') || el.getAttribute('data-formula-type') === 'block';
        return isBlockEq ? `\n\n$$${fClean}$$\n\n` : `$${fClean}$`;
      }
      if (tag === 'SVG') return '';
      if (tag === 'BR') return '\n';
      if (tag === 'HR') return '\n\n---\n\n';

      if (el.classList && el.classList.contains('code-snippet__fix')) {
        return extractWechatCodeBlock(el);
      }
      if (tag === 'PRE') {
        return extractWechatCodeBlock(el);
      }
      if (tag === 'TABLE') {
        return extractWechatTable(el);
      }
      if (tag === 'IMG') {
        const rawSrc = el.getAttribute('data-src') || el.getAttribute('src') || '';
        const fig = registerFigure(rawSrc, el, '');
        if (!fig) return '';
        const altText = fig.caption ? `图 ${fig.index}：${fig.caption}` : `图 ${fig.index}`;
        return `\n\n![${altText}](${fig.url})\n\n`;
      }

      if (/^H[1-6]$/.test(tag)) {
        const lvl = Math.min(6, Math.max(2, parseInt(tag[1], 10) === 1 ? 2 : parseInt(tag[1], 10)));
        const inner = Array.from(el.childNodes).map(c => walk(c, listDepth)).join('').replace(/\s+/g, ' ').trim();
        return inner ? `\n\n${'#'.repeat(lvl)} ${inner}\n\n` : '';
      }

      if (tag === 'UL' || tag === 'OL') {
        const ordered = tag === 'OL';
        let seq = 1;
        const lines = [];
        for (const ch of el.children) {
          if (ch.tagName.toUpperCase() !== 'LI') continue;
          const itemTxt = Array.from(ch.childNodes).map(c => walk(c, listDepth + 1)).join('').trim().replace(/\n{2,}/g, '\n  ');
          if (itemTxt) {
            const prefix = ordered ? `${seq++}. ` : '- ';
            lines.push(`${'  '.repeat(listDepth)}${prefix}${itemTxt}`);
          }
        }
        return lines.length ? `\n\n${lines.join('\n')}\n\n` : '';
      }

      if (tag === 'BLOCKQUOTE') {
        const inner = Array.from(el.childNodes).map(c => walk(c, listDepth)).join('').trim();
        if (!inner) return '';
        const quoted = inner.split('\n').map(l => `> ${l.trim()}`).join('\n');
        return `\n\n${quoted}\n\n`;
      }

      const inner = Array.from(el.childNodes).map(c => walk(c, listDepth)).join('');
      if (!inner) return '';

      if (tag === 'STRONG' || tag === 'B') {
        const t = inner.trim();
        return t && !t.includes('\n') ? ` **${t}** ` : inner;
      }
      if (tag === 'EM' || tag === 'I') {
        const t = inner.trim();
        return t && !t.includes('\n') ? ` *${t}* ` : inner;
      }
      if (tag === 'CODE') {
        const t = inner.replace(/\s+/g, ' ').trim();
        return t ? `\`${t}\`` : '';
      }
      if (tag === 'DEL' || tag === 'S') {
        const t = inner.trim();
        return t && !t.includes('\n') ? `~~${t}~~` : inner;
      }
      if (tag === 'A') {
        const rawHref = el.getAttribute('href') || '';
        const t = inner.replace(/\s+/g, ' ').trim();
        if (!t) return '';
        if (/^https?:\/\//i.test(rawHref) && !/^javascript:/i.test(rawHref)) {
          return `[${t}](${rawHref})`;
        }
        return t;
      }

      const style = (el.getAttribute('style') || '').toLowerCase();
      const isInlineStyled = /display\s*:\s*inline/.test(style);
      if (BLOCK_TAGS.has(tag) && !isInlineStyled) {
        if (hasBlockChild(el)) {
          return inner;
        }
        const trimmed = inner.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
        return trimmed ? `\n\n${trimmed}\n\n` : '';
      }
      return inner;
    };

    const contentRoot = document.querySelector('#js_content') || document.querySelector('.rich_media_content');
    let bodyMd = '';
    if (contentRoot) {
      bodyMd = walk(contentRoot, 0);
    } else {
      // Fallback for WeChat swipe image-note posts ("小绿书").
      const descEl = document.querySelector('#js_image_desc, .share_notice');
      const descText = descEl ? (descEl.innerText || descEl.textContent || '').trim() : '';
      document.querySelectorAll('#js_image_content img, .swiper_item_img img, .wx_img_swiper img').forEach(img => {
        const src = img.getAttribute('data-src') || img.getAttribute('src') || '';
        registerFigure(src, img, '');
      });
      const galleryMd = figures.map(f => `![图 ${f.index}](${f.url})`).join('\n\n');
      bodyMd = [descText, galleryMd].filter(Boolean).join('\n\n');
    }

    // Collapse multiple horizontal spaces on non-code lines while preserving fenced code block indentation.
    const rawLines = bodyMd.split('\n');
    let inFence = false;
    const normLines = rawLines.map(line => {
      if (/^\s*`{3,}/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/(\*\*[^*\n]+\*\*)[ \t]+([，。；：！？、,.!?;:)\]])/g, '$1$2')
        .replace(/([（(\[])[ \t]+(\*\*[^*\n]+\*\*)/g, '$1$2')
        .replace(/[ \t]+$/g, '');
    });
    bodyMd = normLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

    return { bodyMd, figures };
  }

  function collectWechatMetadataAndContent() {
    const canonicalUrl = cleanWechatUrl(metaContent(['og:url']) || location.href);
    const { ctEpoch, msgSourceUrl, scriptNickname } = extractWechatScriptInfo();
    const { dateStr: publishDate, year } = extractWechatPublishDate(ctEpoch);

    let title = '';
    const titleEl = document.querySelector('#activity-name, .rich_media_title, #js_image_content h1');
    if (titleEl) title = titleEl.textContent.replace(/\s+/g, ' ').trim();
    if (!title) title = metaContent(['og:title', 'twitter:title']);
    if (!title && document.title && document.title.trim() !== '微信公众平台') {
      title = document.title.trim();
    }

    const accEl = document.querySelector('#js_name, .wx_follow_nickname, #profileBt a, .profile_nickname, .account_nickname_inner');
    const accountName = (accEl ? accEl.textContent.replace(/\s+/g, ' ').trim() : '') || scriptNickname;

    const authEl = document.querySelector('#js_author_name, .rich_media_meta_text#js_author_name');
    let authorName = (authEl ? authEl.textContent.replace(/\s+/g, ' ').trim() : '') || metaContent(['author']);
    authorName = authorName.replace(/^原创\s*/, '').trim();

    const viewSrcEl = document.querySelector('#js_view_source[href]');
    let readMoreUrl = '';
    if (viewSrcEl) {
      const h = viewSrcEl.getAttribute('href') || '';
      if (/^https?:\/\//i.test(h)) readMoreUrl = h;
    }
    if (!readMoreUrl && msgSourceUrl) readMoreUrl = msgSourceUrl;

    const { bodyMd, figures } = parseWechatArticleDom();
    const plainForScan = `${bodyMd}\n${readMoreUrl}`;
    const citedDois = extractAllDoisFromText(plainForScan, 6);

    let abstractText = decodeJsEscapes(metaContent(['description', 'og:description', 'twitter:description'])).replace(/\s+/g, ' ').trim();
    if (!abstractText || abstractText.length < 40) {
      const paras = bodyMd
        .split(/\n{2,}/)
        .map(p => p.replace(/^#+\s*/, '').replace(/!\[[^\]]*\]\([^)]+\)/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`>_~]/g, '').trim())
        .filter(p => p.length >= 18 && !/^(点击蓝字|关注我们|声明[:：]|版权声明)/.test(p));
      if (paras.length) {
        abstractText = paras.slice(0, 3).join(' ').slice(0, 280);
      }
    }

    const journal = accountName ? `微信公众号 · ${accountName}` : '微信公众号';
    const authors = (authorName && accountName && authorName !== accountName)
      ? `${authorName}; ${accountName}`
      : (authorName || accountName || '');

    const headerLines = [`# ${title || '微信公众号文章'}`, ''];
    headerLines.push(`- **来源**：${journal}`);
    if (authorName) headerLines.push(`- **作者**：${authorName}`);
    if (publishDate) headerLines.push(`- **发布时间**：${publishDate}`);
    headerLines.push(`- **原文链接**：${canonicalUrl}`);
    if (readMoreUrl) headerLines.push(`- **阅读原文**：${readMoreUrl}`);
    if (citedDois.length) headerLines.push(`- **文中提及 DOI**：${citedDois.join(', ')}`);
    headerLines.push('', '---', '', '');

    const fullMarkdown = `${headerLines.join('\n')}${bodyMd || abstractText || '（未提取到正文内容）'}\n`;

    return {
      meta: {
        title,
        authors,
        journal,
        year,
        doi: '',
        pmid: '',
        url: canonicalUrl,
        abstractText,
        publisherUrl: '',
        isWechat: true,
        accountName,
        authorName,
        publishDate,
        readMoreUrl,
        citedDois
      },
      fullMarkdown,
      figures
    };
  }

  function isScholarlyPage() {
    if (window.top !== window.self) return false;
    if (isWechatArticlePage()) return true;
    if (document.contentType === 'application/pdf') {
      return SCHOLARLY_HOSTS.some(h => location.hostname.endsWith(h)) || !!extractDoiFromText(location.href);
    }
    if (metaContent(['citation_doi', 'citation_pmid', 'citation_pdf_url', 'bepress_citation_pdf_url', 'prism.doi', 'citation_journal_title'])) {
      return true;
    }
    const dcId = metaContent(['dc.identifier', 'dc.identifier.doi']);
    if (dcId && extractDoiFromText(dcId)) return true;
    const hostMatch = SCHOLARLY_HOSTS.some(h => location.hostname.endsWith(h));
    if (hostMatch && (extractDoiFromText(location.href) || /\/(article|articles|doi|pii|pmc\/articles|abs|pdf)\b/i.test(location.pathname))) {
      return true;
    }
    return false;
  }

  function normalizeWileyPdf(url) {
    if (!url) return url;
    try {
      const u = new URL(url, location.href);
      if (u.hostname.endsWith('wiley.com') && u.pathname.includes('/doi/epdf/')) {
        u.pathname = u.pathname.replace('/doi/epdf/', '/doi/pdfdirect/');
        u.searchParams.set('download', 'true');
        return u.href;
      }
      return u.href;
    } catch {
      return url;
    }
  }

  // Store only stable identity and file keys. Multiple papers may be open at once.
  const RECENT_CTX_KEY = 'wisp_paper_contexts_v2';
  const CTX_TTL = 30 * 60 * 1000;
  function paperContexts() {
    try {
      const arr = JSON.parse(GM_getValue(RECENT_CTX_KEY, '[]'));
      return arr.filter(c => c.meta && Array.isArray(c.files) && Date.now() - c.ts < CTX_TTL);
    } catch { return []; }
  }

  function publisherId(raw) {
    try {
      const u = new URL(raw);
      if (!/(^|\.)(cell\.com|sciencedirect\.com|sciencedirectassets\.com|elsevier\.com|thelancet\.com)$/i.test(u.hostname)) return '';
      const token = u.searchParams.get('pii') || decodeURIComponent(u.pathname).match(/\/(S[0-9X()-]{15,24})(?:\.pdf|\/|$)/i)?.[1];
      const pii = (token || '').toUpperCase().replace(/[-()]/g, '');
      return /^S[0-9X]{16}$/.test(pii) ? pii : '';
    } catch { return ''; }
  }

  function isSupplementUrl(raw) {
    try {
      return /\/(?:MediaObjects|attachment|suppl_file|esm)\/|\/(?:mmc\d+|[^/]*_MOESM\d+_ESM)\.[a-z0-9]+$/i.test(new URL(raw).pathname);
    } catch { return false; }
  }

  function assetTitle(title) {
    return /^(?:show\s*pdf|download(?:pdf)?|article(?:-pdf)?|main|fulltext|attachment|content|pdf(?:direct| document)?|pdfft|epdf|untitled|document|supplement|mmc\d+|[^\s]*moesm[^\s]*|[a-z]{2,5}\d{3,6}|s[\d()-]{14,})$/i.test((title || '').trim().replace(/\.pdf$/i,''));
  }

  function saveRecentPaperCtx(meta, items, library, match) {
    if (!meta || meta.manual || meta.isWechat || document.contentType === 'application/pdf' || !library) return;
    if (!meta.doi && !meta.pmid && (!meta.title || meta.title.length < 12 || assetTitle(meta.title))) return;
    const key = (meta.doi || meta.pmid || meta.url).toLowerCase();
    const files = [];
    for (const it of items) {
      if (it.localBytes || !it.url || it.id.startsWith('custom-')) continue;
      for (const url of [it.url, ...(it.fallbackUrls || [])]) {
        files.push({ key: dedupeUrlKey(url), pii: publisherId(url), kind: it.kind, roleHint: it.roleHint, label: it.label });
      }
    }
    const {title, doi, pmid, authors, journal, year} = meta;
    const ctx = {
      ts: Date.now(), key, pii: publisherId(meta.url), selectedLibrary: library, paperId: match?.id || '',
      meta: {title, doi, pmid, authors, journal, year, url: dedupeUrlKey(meta.url)}, files: files.slice(0,120)
    };
    try {
      const keep = paperContexts().filter(c => c.key !== key);
      GM_setValue(RECENT_CTX_KEY, JSON.stringify([ctx,...keep].slice(0,24)));
    } catch {}
  }

  function tryInheritRecentPaperCtx(doi) {
    const u = new URL(location.href);
    const key = dedupeUrlKey(u.href), pii = publisherId(u.href);
    const oup = /(^|\.)silverchair\.com$/i.test(u.hostname) && u.pathname.match(/\/([a-z]{2,5}\d{3,6})\.pdf$/i)?.[1]?.toLowerCase();
    const candidates = [];
    for (const c of paperContexts()) {
      const parent = (c.meta.doi || '').toLowerCase();
      if (doi && parent && doi.toLowerCase() !== parent) continue;
      if (pii && c.pii && pii !== c.pii) continue;
      const entry = c.files.find(f => f.key === key);
      const matchesPii = pii && (pii === c.pii || c.files.some(f => f.pii === pii && f.kind === 'fulltext'));
      const score = entry ? 4 : doi && parent === doi.toLowerCase() ? 3 : matchesPii ? 2
        : oup && parent.endsWith('/' + oup) && /(^|\.)oup\.com$/i.test(new URL(c.meta.url).hostname) ? 1 : 0;
      if (score) candidates.push({ ...c, entry, score });
    }
    candidates.sort((a,b)=>b.score-a.score);
    return candidates[0]?.score > (candidates[1]?.score || 0) ? candidates[0] : null;
  }

  function isAggregatorHost(hostname) {
    return /(^|\.)(pmc\.ncbi\.nlm\.nih\.gov|pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov|europepmc\.org)$/i.test(hostname || '');
  }

  function isPmcFileUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      return /(^|\.)(pmc\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov)$/i.test(u.hostname);
    } catch {
      return false;
    }
  }

  function doiToResolverUrl(doi) {
    if (!doi) return '';
    const clean = String(doi).trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
    return clean ? `https://doi.org/${encodeURI(clean)}` : '';
  }

  function findPublisherPageUrl(doi) {
    const host = location.hostname.toLowerCase();
    const isInReferences = el => !!(el && el.closest && el.closest('#references, #bibliography, .references, .bibliography, [id*="reference" i], [id*="bibliograph" i], [class*="reference" i], [class*="bibliograph" i], footer'));

    if (host.endsWith('ncbi.nlm.nih.gov')) {
      const pmcPub = document.querySelector('a[data-ga-label*="publisher_link" i][href], a[aria-label*="publisher site" i][href], a[title*="publisher site" i][href]');
      if (pmcPub && !isInReferences(pmcPub)) {
        try {
          const u = new URL(pmcPub.getAttribute('href'), location.href);
          if (/^https?:$/i.test(u.protocol) && !isAggregatorHost(u.hostname)) return u.href;
        } catch {}
      }
      const pubmedLinks = document.querySelectorAll('.full-text-links-list a[href], .full-text-links a[href], a[data-ga-category="full_text"][href]');
      for (const a of pubmedLinks) {
        if (isInReferences(a)) continue;
        try {
          const u = new URL(a.getAttribute('href'), location.href);
          if (/^https?:$/i.test(u.protocol) && !isAggregatorHost(u.hostname)) return u.href;
        } catch {}
      }
    } else if (host.endsWith('europepmc.org')) {
      const extLinks = document.querySelectorAll('a[href*="doi.org/10."], a[data-test*="fulltext" i][href]');
      for (const a of extLinks) {
        if (isInReferences(a)) continue;
        try {
          const u = new URL(a.getAttribute('href'), location.href);
          if (/^https?:$/i.test(u.protocol) && !isAggregatorHost(u.hostname)) return u.href;
        } catch {}
      }
    }

    if (doi && isAggregatorHost(host)) {
      return doiToResolverUrl(doi);
    }
    return '';
  }

  let cachedWechatBundle = null;

  function collectMetadata() {
    if (isWechatArticlePage()) {
      cachedWechatBundle = collectWechatMetadataAndContent();
      return cachedWechatBundle.meta;
    }
    cachedWechatBundle = null;
    const directPdf = document.contentType === 'application/pdf';
    let doi = extractDoiFromText(metaContent(['citation_doi', 'prism.doi', 'bepress_citation_doi', 'dc.identifier.doi', 'dc.identifier']))
      || extractDoiFromText(location.pathname);
    if (!doi && !directPdf) {
      const doiLink = document.querySelector('a[rel="canonical"][href*="doi.org/10."], .doi a[href*="doi.org/10."], a[data-ga-label="doi"]');
      if (doiLink) doi = extractDoiFromText(doiLink.href);
    }
    let pmid = metaContent(['citation_pmid']).replace(/\D+/g, '');
    if (!pmid && location.hostname === 'pubmed.ncbi.nlm.nih.gov') {
      const m = location.pathname.match(/^\/(\d{5,9})\/?$/);
      if (m) pmid = m[1];
    }

    let title = metaContent(['citation_title', 'dc.title', 'og:title']);
    if (!title) {
      const h1 = document.querySelector('h1.c-article-title, h1.article-header__title, span.title-text, h1.heading-title, h1');
      if (h1) title = h1.textContent.trim();
    }
    if (directPdf) {
      const ctx = tryInheritRecentPaperCtx(doi);
      const asSupp = isSupplementUrl(location.href) || ctx?.entry?.kind === 'supplement';
      const parent = ctx?.meta || { title: '', doi, pmid, url: doi ? doiToResolverUrl(doi) : location.href };
      return {
        ...parent, doi: doi || parent.doi, pdfTab: true, originLibrary: ctx?.selectedLibrary || '',
        originPaper: ctx?.paperId || '', attachment: asSupp,
        fileRole: asSupp ? (ctx?.entry?.kind === 'supplement' ? ctx.entry.roleHint : 'supplement') : 'fulltext',
        fileLabel: ctx?.entry?.label || '', needsIdentity: !(doi || pmid || ctx)
      };
    }
    if (assetTitle(title)) title = '';
    const authors = metaAll(['citation_author', 'dc.creator']).join('; ');
    const journal = metaContent(['citation_journal_title', 'prism.publicationName', 'dc.source']);
    const dateRaw = metaContent(['citation_publication_date', 'citation_date', 'citation_online_date', 'prism.publicationDate', 'dc.date']);
    const ym = dateRaw.match(/\b(19\d\d|20\d\d)\b/);
    const year = ym ? parseInt(ym[1], 10) : null;
    let abstractText = metaContent(['citation_abstract', 'dc.description', 'description']);
    if (!abstractText || abstractText.length < 60) {
      const absEl = document.querySelector('#abstracts, div.abstract.author, section[data-title="Abstract"], #Abs1-content, .abstract-content');
      if (absEl) abstractText = absEl.textContent.replace(/\s+/g, ' ').trim();
    }
    const publisherUrl = findPublisherPageUrl(doi);

    return { title, authors, journal, year, doi, pmid, url: location.href, abstractText, publisherUrl,
      needsIdentity: !doi && !pmid && !title };
  }

  function findMainPdfUrls() {
    if (document.contentType === 'application/pdf') return [location.href];
    const metaPdf = metaContent(['citation_pdf_url', 'bepress_citation_pdf_url']);
    const normMeta = metaPdf ? normalizeWileyPdf(metaPdf) : '';

    const selectors = [
      'a.al-link.pdf',
      'a.article-pdfLink',
      'a.article-pdf',
      'a.pdf-download',
      'a[href*="/pdfft"]',
      'a[href*="/action/showPdf"]',
      'a[href*="/pdfExtended"]',
      'a.article-tools__item__pdf',
      'a.article-tools__pdf',
      'a.ViewPdf',
      'a[data-track-action="download pdf"]',
      'a.c-pdf-download__link',
      'a.article-tools__ctrl--pdf',
      'a.show-pdf',
      'a[href*="/pmc/articles/"][href*="/pdf/"]',
      'a[href*="/articles/PMC"][href*="/pdf/"]',
      'a[data-ga-label*="pdf_download" i]',
      'a[href*="/doi/pdfdirect/"]',
      'a[href*="/doi/epdf/"]',
      'link[rel="alternate"][type="application/pdf"]'
    ];
    const domUrls = [];
    for (const sel of selectors) {
      document.querySelectorAll(sel).forEach(el => {
        const raw = el.href || el.getAttribute('href') || el.getAttribute('data-article-url') || '';
        if (!raw) return;
        try {
          const resolved = normalizeWileyPdf(new URL(raw, location.href).href);
          if (/^https?:\/\//i.test(resolved) && !/(\+html|\.html)(\?|#|$)/i.test(resolved)) {
            domUrls.push(resolved);
          }
        } catch {}
      });
    }
    if (!normMeta && !domUrls.length) {
      for (const a of document.querySelectorAll('a[href]')) {
        const txt = (a.textContent || '').replace(/\s+/g, ' ').trim();
        if (/^(download\s+pdf|view\s+pdf|article\s+pdf|pdf)$/i.test(txt) && !/issue/i.test(txt)) {
          try {
            const resolved = normalizeWileyPdf(new URL(a.getAttribute('href'), location.href).href);
            if (/^https?:\/\//i.test(resolved)) domUrls.push(resolved);
          } catch {}
        }
      }
    }

    const signedCdnRe = /(silverchair-cdn\.com|watermark\.silverchair\.com|sciencedirectassets\.com|[?&](Signature|token|guestAccessKey|md5)=)/i;
    const allCandidates = [];
    const pushRaw = (u, signed) => {
      if (!u) return;
      const bare = u.split('#')[0];
      if (!allCandidates.some(x => x.url.split('#')[0] === bare)) {
        allCandidates.push({ url: u, signed, pmc: isPmcFileUrl(u) });
      }
    };
    for (const u of domUrls) {
      if (signedCdnRe.test(u)) pushRaw(u, true);
    }
    if (normMeta) pushRaw(normMeta, signedCdnRe.test(normMeta));
    for (const u of domUrls) pushRaw(u, false);
    allCandidates.sort((a, b) => Number(a.pmc) - Number(b.pmc) || Number(b.signed) - Number(a.signed));
    return allCandidates.map(x => x.url);
  }

  const SECTION_HEADING_RE = /^(abstract|background(\s+and\s+aims)?|aims?|objectives?|introduction|methods?|materials?\s+and\s+methods?|results?|discussion|conclusions?|summary|references|bibliography|acknowledg(e)?ments?|funding|disclosures?|conflicts?\s+of\s+interest|supplementary\s+(data|materials?|information|files?|tables?|appendix)|supporting\s+information|supplemental\s+(data|materials?|information|files?)|online\s+supplementary\s+materials?|data\s+availability(\s+statement)?)$/i;
  const GENERIC_LINK_TEXT_RE = /^(download(\s+[a-z0-9.+-]+){0,6}(\s*\([^)]*\))?|pdf|xlsx|xlsm|csv|docx|pptx|zip|view|open|file|supplementary\s+(data|materials?|information|file)|supporting\s+information|supplemental\s+(data|materials?|information)|下载.*|打开|查看)$/i;

  function contextLabelForLink(a) {
    const rawDirect = (a.getAttribute('aria-label') || a.getAttribute('title') || a.textContent || '').replace(/\s+/g, ' ').trim();
    const direct = SECTION_HEADING_RE.test(rawDirect) ? '' : rawDirect;

    let container = a.closest('[data-test*="supp" i], .supplemental-information__item, .supplementary-material, .dataSuppLink, [id^="mmc" i], [id^="appsec" i], .Appendices section, .DownloadLink, .c-article-supplementary__item, li, tr, figure, dd');
    if (!container) {
      const near = a.closest('p, div');
      if (near && (near.textContent || '').trim().length <= 260 && near.querySelectorAll('a[href]').length <= 3) {
        container = near;
      }
    }

    let heading = '';
    if (container) {
      const h = container.querySelector('h3, h4, h5, strong, b, .captions, .caption, .c-article-supplementary__title, .dataSuppLinkTitle, dt');
      if (h && !a.contains(h)) {
        const candidate = h.textContent.replace(/\s+/g, ' ').trim();
        if (!SECTION_HEADING_RE.test(candidate) || /^(?:supplementary information|supplemental information)$/i.test(candidate)) heading = candidate;
      }
    }

    const descriptive = container?.querySelector('.caption, .captions, .c-article-supplementary__description, .description, figcaption, p');
    const description = (descriptive?.textContent || '').replace(/\s+/g, ' ').trim();
    if (description && !descriptive.contains(a) && description !== heading && /(?:table|data|supplement|figure|source)/i.test(heading + ' ' + direct + ' ' + description)) {
      return [heading || direct, description].filter(Boolean).join(' · ').slice(0, 140);
    }
    if (heading && (!direct || GENERIC_LINK_TEXT_RE.test(direct))) {
      return heading.length <= 100 ? heading : heading.slice(0, 100);
    }
    if (heading && direct && !heading.toLowerCase().includes(direct.toLowerCase()) && heading.length > direct.length && heading.length <= 100 && !/\.[a-z0-9]{2,5}\]?$/i.test(direct)) {
      return heading;
    }
    if (direct && !GENERIC_LINK_TEXT_RE.test(direct)) return direct;
    return heading || '';
  }

  const IMAGE_SUPP_EXT_RE = /\.(png|jpe?g|gif|bmp|tiff?|webp|svg)(\?|#|$)/i;
  const ARCHIVE_SUPP_EXT_RE = /\.(zip|gz|tar|tgz|7z|rar)(\?|#|$)/i;

  function classifyLink(href, label, sectionText) {
    const hay = `${href} ${label} ${sectionText}`.toLowerCase();
    if (/peer[\s_-]?review|transparent[\s_-]?peer|review[\s_-]?file|reviewer|decision[\s_-]?letter|author[\s_-]?response|rebuttal|referee[\s_-]?report|同行评议|审稿/.test(hay)) {
      return 'peer_review';
    }
    if (IMAGE_SUPP_EXT_RE.test(href)) {
      return 'figure';
    }
    if (/\.(xlsx|xlsm|xls|csv|tsv)(\?|#|$)/i.test(href) || /table\s*s\d|supp.*table|data\s*s\d|补充表/.test(hay)) {
      return 'table';
    }
    return 'supplement';
  }

  function guessFileName(url, label) {
    const cleanLabel = (label || 'attachment').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 60) || 'attachment';
    try {
      const u = new URL(url);
      for (const [k, v] of u.searchParams.entries()) {
        const kl = k.toLowerCase();
        if (kl === 'response-content-disposition' || kl === 'content-disposition') {
          const m = v.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
          if (m && m[1]) return decodeURIComponent(m[1]);
        }
        if ((kl === 'filename' || kl === 'file') && v.includes('.')) return v;
      }
      if (u.hostname.endsWith('qpic.cn')) {
        const wxFmtRaw = (u.searchParams.get('wx_fmt') || '').toLowerCase();
        const wxExt = wxFmtRaw === 'jpeg' ? 'jpg' : (/^(png|jpg|gif|webp)$/.test(wxFmtRaw) ? wxFmtRaw : 'jpg');
        return /\.[a-z0-9]{2,5}$/i.test(cleanLabel) ? cleanLabel : `${cleanLabel}.${wxExt}`;
      }
      const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      if (/\.[a-z0-9]{2,6}$/i.test(seg)) return seg;
    } catch {}
    return cleanLabel;
  }

  function dedupeUrlKey(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      u.hash = ''; u.username = ''; u.password = '';
      const volatileRe = /^(expires|signature|key-pair-id|policy|token|auth|access_token|guestaccesskey|sig|_returnurl|x-amz-[a-z0-9_-]+|awsaccesskeyid|md5|pid|download|utm_[a-z0-9_]+)$/i;
      for (const k of Array.from(u.searchParams.keys())) {
        if (volatileRe.test(k)) u.searchParams.delete(k);
      }
      u.searchParams.sort();
      return u.href;
    } catch {
      return String(rawUrl || '').split('#')[0];
    }
  }

  function urlExpiresEpoch(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      const exp = u.searchParams.get('Expires') || u.searchParams.get('expires') || '';
      const n = parseInt(exp, 10);
      return Number.isFinite(n) ? n : 0;
    } catch {
      return 0;
    }
  }

  function canonicalSuppKey(href, label) {
    const cleanHref = href.split('#')[0];
    const extMatch = `${cleanHref} ${label}`.match(/\.(pdf|xlsx|xlsm|xls|csv|tsv|docx|pptx|zip|gz|txt|png|jpe?g|gif|tiff?|webp)(\?|#|\b|\]|$)/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : '';
    const m =
      cleanHref.match(/inline-supplementary-material-0*(\d+)/i) ||
      `${cleanHref} ${label}`.match(/supp(?:lement)?[\s_-]*0*(\d+)/i) ||
      cleanHref.match(/\bmmc0*(\d+)/i) ||
      cleanHref.match(/MOESM0*(\d+)/i);
    if (m && ext) return `supp-${m[1]}.${ext}`;
    return '';
  }

  function scanCandidates(meta = state.meta) {
    if (isWechatArticlePage()) {
      const bundle = cachedWechatBundle || collectWechatMetadataAndContent();
      cachedWechatBundle = bundle;
      const safeTitle = ((bundle.meta && bundle.meta.title) || '微信公众号文章')
        .replace(/[\\/:*?"<>|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || '微信公众号文章';
      const mdBytes = new TextEncoder().encode(bundle.fullMarkdown);
      const wechatItems = [
        {
          id: 'wechat-md',
          url: bundle.meta.url || cleanWechatUrl(location.href),
          fallbackUrls: [],
          localBytes: mdBytes,
          viaHint: 'wechat-dom-markdown',
          contentTypeHint: 'text/markdown; charset=utf-8',
          fileName: `${safeTitle}.md`,
          label: `${safeTitle}.md`,
          kind: 'fulltext',
          roleHint: 'wechat_article',
          note: '',
          checked: true,
          _domOrder: 0
        }
      ];
      for (const fig of (bundle.figures || []).slice(0, 30)) {
        wechatItems.push({
          id: `wechat-fig-${fig.index}`,
          url: fig.url,
          fallbackUrls: [],
          fileName: fig.fileName,
          label: fig.label,
          kind: 'supplement',
          roleHint: 'wechat_figure',
          note: '',
          checked: false,
          _isImage: true,
          _domOrder: fig.index
        });
      }
      return wechatItems;
    }

    const items = [];
    const seen = new Set();
    const byUrlKey = new Map();
    const bySuppKey = new Map();
    let domSeq = 0;
    const pageBare = location.href.split('#')[0];
    const pageDedupe = dedupeUrlKey(pageBare);
    seen.add(pageBare);
    seen.add(pageDedupe);

    const mainPdfUrls = findMainPdfUrls();
    const mainKeys = new Set(mainPdfUrls.map(dedupeUrlKey));
    if (mainPdfUrls.length) {
      for (const u of mainPdfUrls) {
        seen.add(u.split('#')[0]);
        seen.add(dedupeUrlKey(u));
      }
      const primaryMain = mainPdfUrls[0];
      const asSupp = !!meta?.attachment;
      items.push({
        id: 'main-pdf',
        url: primaryMain,
        fallbackUrls: mainPdfUrls.slice(1),
        fileName: guessFileName(primaryMain, asSupp ? '补充材料.pdf' : '正文 PDF'),
        label: meta?.fileLabel || (asSupp ? guessFileName(primaryMain, '补充材料 PDF') : '正文 PDF'),
        kind: asSupp ? 'supplement' : 'fulltext',
        roleHint: meta?.fileRole || 'fulltext',
        note: '',
        checked: true,
        _domOrder: domSeq++
      });
    }

    const fileExtRe = /\.(pdf|xlsx|xlsm|xls|csv|tsv|docx|pptx|zip|gz|txt|md|mp4|mov|webm|avi|cif|map)(\?|$)/i;
    const suppPathRe = /(\/esm\/|MediaObjects|MOESM|\bmmc\d+|highwire\/filestream|inline-supplementary-material|\/suppl\/|peer[-_]?review[-_]?file)/i;
    const blockedHostRe = /(^|\.)(google\.com|google\.cn|scholar\.google\.[a-z.]+|scopus\.com|webofscience\.com|clarivate\.com|crossref\.org|orcid\.org|altmetric\.com|plu\.mx|mendeley\.com|researchgate\.net|twitter\.com|x\.com|facebook\.com|linkedin\.com)$/i;

    document.querySelectorAll('a[href]').forEach(a => {
      let parsedUrl;
      try { parsedUrl = new URL(a.getAttribute('href'), location.href); } catch { return; }
      const href = parsedUrl.href;
      if (!/^https?:\/\//i.test(href)) return;
      if (blockedHostRe.test(parsedUrl.hostname)) return;
      if (parsedUrl.hostname === 'pubmed.ncbi.nlm.nih.gov') return;

      const bare = href.split('#')[0];
      if (bare === pageBare || seen.has(bare) || dedupeUrlKey(bare) === pageDedupe) return;
      if (parsedUrl.hostname.endsWith('doi.org') && !fileExtRe.test(bare)) return;
      if (/\/(login|signin|shibboleth|cite|export|rightslink|permissions|scholar_lookup|showFullTableHTML)\b/i.test(bare)) return;
      if (/\/(gr\d+|fx\d+)(_lrg)?\.(jpg|jpeg|png|gif|tif|webp)(\?|$)/i.test(bare)) return;
      if (/full[\s_-]?issue/i.test((a.textContent || '') + ' ' + bare)) return;
      if (/[?&]with-ds=yes\b/i.test(bare)) return;

      // Never pick up citations, bibliography, related-articles, tabs, or footer links as supplements.
      if (a.closest('#references, #bibliography, .references, .bibliography, [id*="reference" i], [id*="bibliograph" i], [class*="reference" i], [class*="bibliograph" i], [class*="related" i], [class*="metrics" i], [role="tablist"], footer, nav')) {
        return;
      }

      const sec = a.closest('[id*="supp" i], [id*="appendi" i], [id*="appsec" i], [id*="mmc" i], [id*="peer" i], [class*="supp" i], [class*="appendi" i], [class*="attach" i], [data-title*="Supp" i], [data-title*="Append" i], [data-title*="Peer" i]');
      const secTitle = sec ? ((sec.querySelector('h2, h3, h4') || {}).textContent || sec.id || '') : '';
      const label = contextLabelForLink(a);

      // Always match extensions and supplement path patterns against `bare` (without `#hash`) so in-page `#mmc1` anchors are never mistaken for files.
      const isExt = fileExtRe.test(bare) || /[?&]download=(true|1)\b/i.test(bare);
      // Skip HighWire / publisher HTML section tabs like `.supplementary-material` or `/supplementary-materials` that are not actual files.
      if (!isExt && /(\.supplementary-material|\/supplementary-materials?|\/suppl\/DC\d+)\/?(\?|$)/i.test(bare)) return;
      if (!isExt && /^(supplementary\s+materials?|supporting\s+information|supplemental\s+information)$/i.test(label.trim())) return;

      const isSuppPath = suppPathRe.test(bare) && (isExt || /filestream|MOESM|\bmmc\d+/i.test(bare));
      const inSuppSection = !!sec && isExt;
      const isPeerFile = isExt && /peer[\s_-]?review|review[\s_-]?file|decision[\s_-]?letter|author[\s_-]?response/i.test(`${bare} ${label}`);

      if (!isSuppPath && !inSuppSection && !isPeerFile) return;

      seen.add(bare);
      const normHref = normalizeWileyPdf(bare);
      if (mainKeys.has(dedupeUrlKey(normHref))) return;
      const urlKey = dedupeUrlKey(normHref);
      const role = classifyLink(normHref, label, secTitle);
      const fileName = guessFileName(normHref, label);
      const isArchive = ARCHIVE_SUPP_EXT_RE.test(normHref) || ARCHIVE_SUPP_EXT_RE.test(fileName);
      const isImage = IMAGE_SUPP_EXT_RE.test(normHref) || IMAGE_SUPP_EXT_RE.test(fileName);
      const suppKey = canonicalSuppKey(normHref, label);

      // Deduplicate identical CDN asset paths that only differ in CloudFront / S3 signature query parameters.
      if (byUrlKey.has(urlKey)) {
        const existing = items[byUrlKey.get(urlKey)];
        if (existing) {
          if (label && (existing.label === existing.fileName || GENERIC_LINK_TEXT_RE.test(existing.label) || SECTION_HEADING_RE.test(existing.label))) {
            existing.label = label;
          }
          const preferNew = (isPmcFileUrl(existing.url) && !isPmcFileUrl(normHref))
            || urlExpiresEpoch(normHref) > urlExpiresEpoch(existing.url);
          if (preferNew) {
            existing.fallbackUrls = [existing.url, ...(existing.fallbackUrls || [])];
            existing.url = normHref;
          } else if (normHref !== existing.url) {
            existing.fallbackUrls = [...(existing.fallbackUrls || []), normHref];
          }
        }
        return;
      }

      if (suppKey && bySuppKey.has(suppKey)) {
        const existing = items[bySuppKey.get(suppKey)];
        // Prefer specific filenames like `[gutjnl-...supp001.pdf]` over generic `Data supplement 1` for the display label.
        if (existing && /^data\s+supplement\s+\d+$/i.test(existing.label) && label && !/^data\s+supplement/i.test(label)) {
          existing.label = label;
        }
        const preferNew = (isPmcFileUrl(existing.url) && !isPmcFileUrl(normHref))
          || (/highwire\/filestream/i.test(normHref) && !/highwire\/filestream/i.test(existing.url));
        if (existing && preferNew) {
          existing.fallbackUrls = [existing.url, ...(existing.fallbackUrls || [])];
          existing.url = normHref;
          existing.fileName = guessFileName(normHref, existing.label);
        } else if (existing && normHref !== existing.url) {
          existing.fallbackUrls = [...(existing.fallbackUrls || []), normHref];
        }
        return;
      }

      byUrlKey.set(urlKey, items.length);
      if (suppKey) bySuppKey.set(suppKey, items.length);
      items.push({
        id: `att-${items.length}`,
        url: normHref,
        fallbackUrls: [],
        fileName,
        label: label || fileName,
        kind: 'supplement',
        roleHint: role,
        note: '',
        checked: false,
        _isArchive: isArchive,
        _isImage: isImage,
        _domOrder: domSeq++
      });
    });

    const suppPriority = it => {
      if (it.kind === 'fulltext') return 0;
      if (it._isImage) return 5;
      if (it._isArchive) return 4;
      if (it.roleHint === 'peer_review') return 1;
      if (it.roleHint === 'table') return 2;
      return 3;
    };
    items.sort((a, b) => suppPriority(a) - suppPriority(b) || (a._domOrder - b._domOrder));

    selectMissing(items, null);
    return items;
  }

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      const timeoutMs = opts.timeout || 120000;
      let settled = false;
      let handle = null;
      const abort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { handle?.abort?.(); } catch {}
        reject(opts.signal.reason || new Error('下载已停止'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { if (handle && typeof handle.abort === 'function') handle.abort(); } catch {}
        reject(new Error('请求超时'));
      }, timeoutMs);

      const details = {
        method: opts.method || 'GET',
        url: opts.url,
        headers: opts.headers || {},
        data: opts.data,
        responseType: opts.responseType || 'text',
        anonymous: false,
        timeout: timeoutMs,
        onload: res => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        },
        onerror: err => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error((err && err.error) || '网络请求失败'));
        },
        ontimeout: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error('请求超时'));
        }
      };
      if (opts.signal) {
        if (opts.signal.aborted) return abort();
        opts.signal.addEventListener('abort', abort, { once: true });
      }
      if (opts.onProgress) details.onprogress = e => {
        if (!settled) opts.onProgress(e.loaded, e.total || 0);
      };
        handle = GM_xmlhttpRequest(details);
    });
  }

  // Only translate failures on the loopback transport. A publisher's download
  // errors and a live receiver's Wisp/MCP errors have different remedies.
  async function requestBridge(opts) {
    let timedOut = false;
    try {
      const res = await gmRequest(opts);
      if (res.status) return res;
    } catch (err) {
      timedOut = err.message === '请求超时';
    }
    const message = timedOut
      ? '本地 Wisp Bridge 响应超时，请稍后重试。'
      : '未连接到本地 Wisp Bridge（127.0.0.1:19421）。请确认后台已启动，或双击安装目录的 start-background.vbs。';
    const warning = opts.method === 'POST' ? '写入结果未确认，请先核对库中记录，避免重复提交。' : '';
    throw Object.assign(new Error(message + warning), { bridgeOffline: true });
  }

  async function bridgeGetStatus(meta, libraryId) {
    const q = new URLSearchParams();
    if (meta.doi) q.set('doi', meta.doi);
    if (meta.pmid) q.set('pmid', meta.pmid);
    if (meta.title) q.set('title', meta.title);
    if (libraryId) q.set('library', libraryId);
    const res = await requestBridge({
      method: 'GET',
      url: `${BRIDGE_BASE}/status?${q.toString()}`,
      headers: { 'X-Wisp-Bridge': BRIDGE_HEADER },
      timeout: 8000
    });
    let parsed = null;
    try { parsed = JSON.parse(res.responseText || '{}'); } catch {}
    if (res.status !== 200 || !parsed || !parsed.ok) {
      const detail = parsed?.error || (res.status === 200 ? '本地接口返回了无效数据' : `HTTP ${res.status}`);
      const message = parsed?.bridgeOnline ? 'Bridge 已连接，查询 Wisp Study 失败。' + detail : detail;
      throw Object.assign(new Error(message), { bridgeResponded: true, _bridgeOnline: !!parsed?.bridgeOnline });
    }
    return parsed;
  }

  async function bridgePostIngest(payload) {
    const res = await requestBridge({
      method: 'POST',
      url: `${BRIDGE_BASE}/ingest`,
      headers: {
        'Content-Type': 'application/json',
        'X-Wisp-Bridge': BRIDGE_HEADER
      },
      data: JSON.stringify(payload),
      timeout: 180000
    });
    const parsed = JSON.parse(res.responseText || '{}');
    if (res.status >= 400 || !parsed.ok) {
      throw Object.assign(new Error(parsed.error || `入库失败 (HTTP ${res.status})`), { logged: parsed.logged });
    }
    return parsed;
  }

  function hasPdfMagic(u8) {
    const lim = Math.min(u8.length, 1024);
    for (let i = 0; i <= lim - 5; i++) {
      if (u8[i] === 0x25 && u8[i + 1] === 0x50 && u8[i + 2] === 0x44 && u8[i + 3] === 0x46 && u8[i + 4] === 0x2d) return true;
    }
    return false;
  }

  function looksLikeHtml(u8) {
    if (!u8 || !u8.length) return false;
    let head = new TextDecoder('utf-8', { fatal: false }).decode(u8.subarray(0, Math.min(u8.length, 4096)));
    if (head.charCodeAt(0) === 0xfeff) head = head.slice(1);
    head = head.trimStart().toLowerCase();
    while (head.startsWith('<!--')) {
      const end = head.indexOf('-->');
      if (end < 0) return true;
      head = head.slice(end + 3).trimStart();
    }
    return head.startsWith('<!doctype html')
      || head.startsWith('<html')
      || head.startsWith('<head')
      || head.startsWith('<body')
      || head.startsWith('<meta ')
      || head.startsWith('<title')
      || head.startsWith('<script');
  }

  function extractHtmlTitle(u8) {
    if (!u8 || !u8.length) return '';
    const sample = new TextDecoder('utf-8', { fatal: false }).decode(u8.subarray(0, Math.min(u8.length, 4096)));
    const m = sample.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!m) return '';
    return m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function isImageBytes(u8) {
    if (!u8 || u8.length < 6) return false;
    if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return true;
    if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return true;
    if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) return true;
    if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 && u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) return true;
    return false;
  }

  function classifyInvalidPayload(u8, wantPdf) {
    if (!u8 || u8.length === 0) {
      return { kind: 'empty', reason: '返回内容为空（0 字节）' };
    }
    if (looksLikeHtml(u8)) {
      const title = extractHtmlTitle(u8);
      const headSample = new TextDecoder('utf-8', { fatal: false }).decode(u8.subarray(0, Math.min(u8.length, 4096)));
      if (/preparing\s+to\s+download/i.test(title) || /preparing\s+to\s+download|cloudpmc-viewer-pow/i.test(headSample)) {
        return {
          kind: 'download_interstitial',
          reason: '站点返回「Preparing to download」下载准备页，未直接返回文件内容'
        };
      }
      if (/just a moment|attention required|cloudflare|verify you are human|security check|security verification/i.test(`${title} ${headSample.slice(0, 600)}`)) {
        return {
          kind: 'challenge_html',
          reason: `站点安全验证页拦截${title ? `（${title}）` : ''}`
        };
      }
      if (wantPdf) {
        return {
          kind: 'html_instead_of_pdf',
          reason: `拿到的不是 PDF（${title ? `返回网页：${title}` : '多半是阅读器外壳页、登录页或验证页'}）`
        };
      }
      return {
        kind: 'html_instead_of_file',
        reason: `拿到的不是文件而是 HTML 网页${title ? `（${title}）` : ''}`
      };
    }
    if (wantPdf && !hasPdfMagic(u8)) {
      if (isImageBytes(u8)) {
        return { kind: 'not_pdf', reason: '拿到的不是 PDF（返回的是图片而非 PDF）' };
      }
      return { kind: 'not_pdf', reason: '拿到的不是有效的 PDF 文件' };
    }
    return null;
  }

  function cleanExtractedUrl(raw) {
    return String(raw || '')
      .replace(/\\u0026/gi, '&')
      .replace(/\\\//g, '/')
      .replace(/&amp;/gi, '&')
      .replace(/['"\\]+$/, '')
      .trim();
  }

  function isPlausiblePdfTarget(urlStr, baseBare) {
    if (!urlStr) return false;
    const bare = urlStr.split('#')[0];
    if (!/^https?:\/\//i.test(bare) || bare === baseBare) return false;
    if (/sdfestaticassets|\/1px\.png\b/i.test(bare)) return false;
    if (/\.(png|gif|jpe?g|svg|webp|ico|css|js|woff2?)(\?|$)/i.test(bare)) return false;
    return true;
  }

  function extractEmbeddedPdfUrl(htmlText, baseUrl) {
    const baseBare = (baseUrl || '').split('#')[0];
    // 1. Direct signed CDN PDF stream URLs (ScienceDirect S3 / Silverchair watermark02 / OUP CloudFront).
    const cdnMatch = htmlText.match(/https?:\/\/(?:pdf\.sciencedirectassets\.com|watermark\d*\.silverchair\.com|oup\.silverchair-cdn\.com)\/[^"'\s<>]+/i);
    if (cdnMatch) {
      const cleaned = cleanExtractedUrl(cdnMatch[0]);
      if (isPlausiblePdfTarget(cleaned, baseBare)) return cleaned;
    }
    try {
      const doc = new DOMParser().parseFromString(htmlText, 'text/html');
      // 2. Meta refresh redirect (e.g. ScienceDirect /pdfft wrapper).
      const refresh = doc.querySelector('meta[http-equiv="refresh" i]');
      if (refresh && refresh.content) {
        const m = refresh.content.match(/url\s*=\s*(.+)$/i);
        if (m) {
          const resolved = new URL(cleanExtractedUrl(m[1].trim().replace(/^['"]|['"]$/g, '')), baseUrl).href;
          if (isPlausiblePdfTarget(resolved, baseBare)) return resolved;
        }
      }
      // 3. Explicit redirect fallback link (e.g. ScienceDirect #redirect-message-link).
      const redirLink = doc.querySelector('a#redirect-message-link[href], a[href*="pdf.sciencedirectassets.com" i], a[href*="watermark"][href*="silverchair.com" i]');
      if (redirLink) {
        const resolved = new URL(redirLink.getAttribute('href'), baseUrl).href;
        if (isPlausiblePdfTarget(resolved, baseBare)) return resolved;
      }
      // 4. Embedded PDF viewer frames (strictly excluding <noscript> tracking pixels and static asset images).
      const frames = doc.querySelectorAll('iframe[src*="pdf.sciencedirectassets.com" i], iframe[src*="silverchair" i], iframe[src*="pdf" i], embed[type="application/pdf"], embed[src*=".pdf" i], object[data*=".pdf" i]');
      for (const frame of frames) {
        if (frame.closest('noscript')) continue;
        const src = frame.getAttribute('src') || frame.getAttribute('data');
        if (!src) continue;
        const resolved = new URL(src, baseUrl).href;
        if (isPlausiblePdfTarget(resolved, baseBare)) return resolved;
      }
      // 5. Alternate citation_pdf_url meta if pointing to a different endpoint.
      const meta = doc.querySelector('meta[name="citation_pdf_url" i], meta[property="citation_pdf_url" i]');
      if (meta && meta.content) {
        const resolved = new URL(meta.content, baseUrl).href;
        if (isPlausiblePdfTarget(resolved, baseBare)) return resolved;
      }
    } catch {}
    return '';
  }

  async function bridgePostLog(payload) {
    try {
      await gmRequest({
        method: 'POST',
        url: `${BRIDGE_BASE}/log`,
        headers: {
          'Content-Type': 'application/json',
          'X-Wisp-Bridge': BRIDGE_HEADER
        },
        data: JSON.stringify(payload),
        timeout: 8000
      });
    } catch {}
  }

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function parseHeaderValue(rawHeaders, name) {
    if (!rawHeaders) return '';
    const re = new RegExp(`^${name}\\s*:\\s*(.+)$`, 'im');
    const m = String(rawHeaders).match(re);
    return m ? m[1].trim() : '';
  }

  function retryWaitMs(retryAfterHeader, attempt) {
    const header = (retryAfterHeader || '').trim();
    if (header) {
      const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
      if (Number.isFinite(ms)) return Math.max(0, ms);
    }
    return [2400,4800,8500][attempt] || 6000;
  }

  function stopError(kind, message) {
    return Object.assign(new Error(message), { _kind: kind });
  }

  function waitForDownload(ms, signal) {
    if (!signal) return sleep(ms);
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const done = () => { signal.removeEventListener('abort', abort); resolve(); };
      const timer = setTimeout(done, ms);
      function abort() { clearTimeout(timer); reject(signal.reason); }
      signal.addEventListener('abort', abort, { once:true });
    });
  }

  // The Rust receiver accepts a 200 MiB JSON body. Keep margin for metadata and base64.
  const MAX_RAW_BYTES = 144 * 1024 * 1024;
  const BATCH_BYTES = 32 * 1024 * 1024;
  const DOWNLOAD_TIMEOUT = 180000;
  function checkLength(size) {
    if (size > MAX_RAW_BYTES) throw stopError('too_large','超过单文件 144 MiB 上限，请单独在 Wisp 导入');
  }

  async function readResponse(response, progress) {
    const total = Number(response.headers.get('content-length')) || 0;
    checkLength(total);
    if (!response.body?.getReader) {
      const data = new Uint8Array(await response.arrayBuffer());
      checkLength(data.length);
      return data;
    }
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    try {
      for (;;) {
        const {value,done} = await reader.read();
        if (done) break;
        size += value.length;
        checkLength(size);
        parts.push(value);
        progress?.(size,total);
      }
    } catch (err) { await reader.cancel().catch(()=>{}); throw err; }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { bytes.set(part,offset); offset += part.length; }
    return bytes;
  }

  async function fetchRawBytes(url, onRetryNote, controls = {}) {
    const {signal,progress} = controls;
    const t0 = Date.now();
    const target = new URL(url,location.href);
    let useWindow = target.origin === location.origin;
    let windowFetchError = '';
    let retries = 0;
    let trace = {};
    try {
      for (;;) {
        signal?.throwIfAborted();
        let response, retryAfter;
        if (useWindow) {
          try {
            response = await window.fetch(target.href,{credentials:'include',signal});
          } catch (err) {
            signal?.throwIfAborted();
            windowFetchError = err.message;
            useWindow = false;
          }
        }
        if (!useWindow) {
          response = await gmRequest({
            method:'GET',url,headers:{Accept:'application/pdf,application/octet-stream,*/*;q=0.9'},
            responseType:'arraybuffer', signal, onProgress:progress, timeout:DOWNLOAD_TIMEOUT
          });
        }
        const status = response.status;
        const header = name => useWindow ? response.headers.get(name) : parseHeaderValue(response.responseHeaders,name);
        trace = {
          requestedUrl:url, finalUrl:(useWindow ? response.url : response.finalUrl) || url,
          via:useWindow?'window.fetch':'GM_xmlhttpRequest',httpStatus:status,contentType:header('content-type') || '',
          retries, windowFetchError
        };
        if (status >= 200 && status < 300) {
          const bytes = useWindow ? await readResponse(response, progress) : new Uint8Array(response.response || new ArrayBuffer(0));
          checkLength(bytes.length);
          return {...trace, bytes, elapsedMs:Date.now()-t0};
        }
        if (useWindow) response.body?.cancel?.().catch(()=>{});
        if (status === 401 || status === 403) {
          throw stopError('access','HTTP ' + status + '，请在浏览器打开文件确认访问权限，或拖入已下载文件');
        }
        if ([429,502,503,504].includes(status) && retries < 3) {
          retryAfter = retryWaitMs(header('retry-after'),retries);
          if (retryAfter <= 30000) {
            retries++;
            onRetryNote?.(`HTTP ${status}，等待 ${(retryAfter/1000).toFixed(1)} 秒后重试 (${retries}/3)`);
            await waitForDownload(retryAfter,signal);
            continue;
          }
        }
        throw stopError('http','HTTP ' + status + '，请稍后重试');
      }
    } catch (err) {
      const failure = signal?.aborted ? signal.reason : err;
      failure._trace = {via:useWindow?'window.fetch':'GM_xmlhttpRequest', requestedUrl:url, ...trace, retries, elapsedMs:Math.max(1,Date.now()-t0)};
      failure._kind ||= failure.message === '请求超时' ? 'timeout' : 'network';
      throw failure;
    }
  }

  async function fetchSmartBytes(url, expectPdf, onRetryNote, controls) {
    const first = await fetchRawBytes(url, onRetryNote, controls);
    let { bytes, finalUrl, via, httpStatus, contentType, retries, elapsedMs, windowFetchError } = first;
    const wantPdf = !!(expectPdf || /\.pdf(\?|#|$)/i.test(url));
    // Unwrap intermediate HTML PDF viewer wrappers (e.g. ScienceDirect / Gastroenterology / Wiley / Silverchair).
    if (wantPdf && !hasPdfMagic(bytes) && looksLikeHtml(bytes)) {
      const html = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      const kind = classifyInvalidPayload(bytes,true)?.kind;
      const blocked = ['download_interstitial','challenge_html'].includes(kind) || /\/article-abstract\//i.test(finalUrl);
      const inner = blocked ? '' : extractEmbeddedPdfUrl(html, finalUrl);
      if (inner && inner !== url) {
        const second = await fetchRawBytes(inner, onRetryNote, controls);
        bytes = second.bytes;
        finalUrl = second.finalUrl;
        via = `${via}->${second.via}`;
        httpStatus = second.httpStatus;
        contentType = second.contentType;
        retries += second.retries;
        elapsedMs += second.elapsedMs;
        if (!windowFetchError && second.windowFetchError) windowFetchError = second.windowFetchError;
      }
    }

    const invalid = classifyInvalidPayload(bytes, wantPdf);
    if (invalid) {
      const err = new Error(invalid.reason);
      err._kind = invalid.kind;
      err._trace = {
        ok: false,
        requestedUrl: url,
        finalUrl,
        via,
        windowFetchError: windowFetchError || undefined,
        httpStatus,
        contentType,
        sizeBytes: bytes.length,
        retries,
        elapsedMs
      };
      throw err;
    }

    return {
      bytes,
      finalUrl,
      trace: {
        ok: true,
        requestedUrl: url,
        finalUrl,
        via,
        windowFetchError: windowFetchError || undefined,
        httpStatus,
        contentType,
        sizeBytes: bytes.length,
        retries,
        elapsedMs
      }
    };
  }

  async function fetchItemWithFallbacks(it, onRetryNote, interstitialHosts, controls) {
    const rawCandidates = [it.url, ...(it.fallbackUrls || [])].filter(Boolean);
    if (!rawCandidates.length) throw new Error('无可用下载链接');

    const usableCandidates = [];
    let skippedHost = '';
    for (const c of rawCandidates) {
      let h = '';
      try { h = new URL(c, location.href).hostname.toLowerCase(); } catch {}
      if (h && interstitialHosts && interstitialHosts.has(h)) {
        if (!skippedHost) skippedHost = h;
      } else {
        usableCandidates.push(c);
      }
    }

    if (usableCandidates.length === 0) {
      const err = new Error(`站点（${skippedHost}）已返回「Preparing to download」下载准备页，跳过重复请求`);
      err._kind = 'download_interstitial';
      err._host = skippedHost;
      err._shortCircuited = true;
      err._trace = {
        ok: false,
        requestedUrl: it.url,
        finalUrl: '',
        via: 'short-circuit(interstitial)',
        httpStatus: null,
        contentType: '',
        sizeBytes: 0,
        headPreview: 'Skipped: same-host download interstitial already detected',
        retries: 0,
        elapsedMs: 0
      };
      throw err;
    }

    let lastErr = null;
    for (let uIdx = 0; uIdx < usableCandidates.length; uIdx++) {
      const targetUrl = usableCandidates[uIdx];
      try {
        if (interstitialHosts.has(new URL(targetUrl,location.href).hostname)) continue;
        const res = await fetchSmartBytes(targetUrl, it.kind === 'fulltext', onRetryNote, controls);
        if (uIdx > 0 || skippedHost) {
          res.trace.via = `${res.trace.via} (fallback)`;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (controls?.signal?.aborted || ['access','challenge_html','too_large'].includes(err?._kind) || err?._trace?.httpStatus === 429) throw err;
        if (err && err._kind === 'download_interstitial') {
          try {
            const h = new URL(targetUrl, location.href).hostname.toLowerCase();
            if (h) {
              err._host = h;
              if (interstitialHosts) interstitialHosts.add(h);
            }
          } catch {}
        }
        if (uIdx + 1 < usableCandidates.length && onRetryNote) {
          onRetryNote(`主链接不可用 (${err.message})，切换备用链接继续导入…`);
        }
      }
    }
    throw lastErr || new Error('无可用下载链接');
  }

  function bytesToBase64(u8) {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < u8.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  // ---- Position Storage, Display Preferences & Drag State ----
  const POS_KEY = 'wisp_bridge_pos_v2';
  const PREFS_KEY = 'wisp_bridge_prefs_v1';

  function loadSavedPos() {
    try {
      const raw = typeof GM_getValue === 'function' ? GM_getValue(POS_KEY, '') : localStorage.getItem(POS_KEY);
      if (raw) {
        const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (p && typeof p.right === 'number' && typeof p.bottom === 'number') return p;
      }
    } catch {}
    return { right: 16, bottom: 24, dock: '' };
  }

  function savePos(pos) {
    try {
      const str = JSON.stringify(pos);
      if (typeof GM_setValue === 'function') GM_setValue(POS_KEY, str);
      localStorage.setItem(POS_KEY, str);
    } catch {}
  }

  function normalizeSiteHost(hostname) {
    return String(hostname || '').trim().toLowerCase().replace(/^www\./, '');
  }

  function currentSiteKey() {
    const h = normalizeSiteHost(location.hostname);
    if (h) return h;
    return location.protocol === 'file:' ? 'file://local' : String(location.origin || 'local').toLowerCase();
  }

  function formatSiteLabel(siteKey) {
    return siteKey === 'file://local' ? '本地文件页面' : siteKey;
  }

  function normalizeStoredSiteKey(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (s === 'file://local' || s.includes('://')) return s;
    return normalizeSiteHost(s);
  }

  function loadPrefs() {
    const fallback = { globalAutoHide: false, disabledHosts: [], selection: {} };
    try {
      const raw = typeof GM_getValue === 'function' ? GM_getValue(PREFS_KEY, '') : localStorage.getItem(PREFS_KEY);
      if (!raw) return fallback;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!parsed || typeof parsed !== 'object') return fallback;
      const hosts = Array.isArray(parsed.disabledHosts)
        ? Array.from(new Set(parsed.disabledHosts.map(normalizeStoredSiteKey).filter(Boolean)))
        : [];
      return {
        globalAutoHide: Boolean(parsed.globalAutoHide),
        selection: parsed.selection || {},
        disabledHosts: hosts
      };
    } catch {
      return fallback;
    }
  }

  let registeredMenuIds = [];

  function updatePrefs(mutator) {
    const next = loadPrefs();
    mutator(next);
    next.disabledHosts = Array.from(new Set((next.disabledHosts || []).map(normalizeStoredSiteKey).filter(Boolean)));
    next.globalAutoHide = Boolean(next.globalAutoHide);
    try {
      const str = JSON.stringify(next);
      if (typeof GM_setValue === 'function') {
        GM_setValue(PREFS_KEY, str);
      } else {
        localStorage.setItem(PREFS_KEY, str);
      }
    } catch {}
    syncMenuCommands();
    return next;
  }

  function shouldAutoMount() {
    const prefs = loadPrefs();
    if (prefs.globalAutoHide) return false;
    const site = currentSiteKey();
    if (site && prefs.disabledHosts.includes(site)) return false;
    return true;
  }

  function syncMenuCommands() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') {
      for (const id of registeredMenuIds) {
        try { GM_unregisterMenuCommand(id); } catch {}
      }
      registeredMenuIds = [];
    } else if (registeredMenuIds.length > 0) {
      return;
    }

    const pushCmd = (label, fn) => {
      try {
        const id = GM_registerMenuCommand(label, fn);
        registeredMenuIds.push(id !== undefined ? id : label);
      } catch {}
    };

    pushCmd('打开 / 显示 Wisp Study 入库面板', () => mountUi(true));

    if (typeof GM_unregisterMenuCommand === 'function') {
      const prefs = loadPrefs();
      const site = currentSiteKey();
      const siteDisabled = Boolean(site && prefs.disabledHosts.includes(site));
      if (siteDisabled) {
        pushCmd(`✓ 恢复在此网站自动显示 (${formatSiteLabel(site)})`, () => {
          updatePrefs(p => { p.disabledHosts = p.disabledHosts.filter(h => h !== site); });
          if (isScholarlyPage() || hostEl) mountUi(false);
        });
      }
      if (prefs.globalAutoHide) {
        pushCmd('✓ 恢复全局自动显示悬浮球', () => {
          updatePrefs(p => { p.globalAutoHide = false; });
          if (isScholarlyPage() || hostEl) mountUi(false);
        });
      }
      if (prefs.disabledHosts.length > (siteDisabled ? 1 : 0)) {
        pushCmd(`清空已禁用的网站列表 (${prefs.disabledHosts.length} 个)`, () => {
          updatePrefs(p => { p.disabledHosts = []; });
          if (isScholarlyPage() || hostEl) mountUi(false);
        });
      }
    }
  }

  // ---- Shadow DOM UI ----
  let hostEl = null;
  let pos = loadSavedPos();
  let state = {
    open: false,
    closeMenuOpen: false,
    closeScope: 'page',
    hiddenForPage: false,
    listFolded: false,
    online: false,
    bridgeAlive: false,
    connectionError: '',
    busy: false,
    statusText: '',
    statusTone: 'muted',
    guideMode: '',
    libraries: [],
    selectedLibrary: '',
    matched: null,
    pending: false,
    revision: 0,
    run: null,
    ocr: [],
    folded: new Set(),
    initializedGroups: false,
    showPrefs: false,
    editIdentity: false,
    meta: null,
    items: []
  };

  function clampPos() {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    pos.right = Math.max(0, Math.min(Math.max(0, vw - 44), pos.right));
    pos.bottom = Math.max(8, Math.min(Math.max(8, vh - 46), pos.bottom));
  }

  function applyWrapPosition() {
    const shadow = hostEl && hostEl._shadow;
    if (!shadow) return;
    const wrap = shadow.querySelector('.wrap');
    if (!wrap) return;
    clampPos();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    if (!state.open && pos.dock === 'right') {
      wrap.style.left = 'auto';
      wrap.style.right = '0px';
      wrap.style.bottom = `${Math.round(pos.bottom)}px`;
    } else if (!state.open && pos.dock === 'left') {
      wrap.style.right = 'auto';
      wrap.style.left = '0px';
      wrap.style.bottom = `${Math.round(pos.bottom)}px`;
    } else if (state.open) {
      const cardEl = shadow.querySelector('.card');
      const cardH = (cardEl && cardEl.offsetHeight) || 320;
      const effRight = Math.max(10, Math.min(Math.max(10, vw - (cardEl?.offsetWidth || 366) - 10), pos.right));
      const effBottom = Math.max(10, Math.min(Math.max(10, vh - cardH - 10), pos.bottom));
      wrap.style.left = 'auto';
      wrap.style.right = `${Math.round(effRight)}px`;
      wrap.style.bottom = `${Math.round(effBottom)}px`;
    } else {
      wrap.style.left = 'auto';
      wrap.style.right = `${Math.round(pos.right)}px`;
      wrap.style.bottom = `${Math.round(pos.bottom)}px`;
    }
  }

  function dockToNearestEdge() {
    const vw = window.innerWidth || 1280;
    state.open = false;
    state.closeMenuOpen = false;
    if (pos.right > vw / 2) {
      pos.right = vw - 38;
      pos.dock = 'left';
    } else {
      pos.right = 0;
      pos.dock = 'right';
    }
    savePos(pos);
    render();
  }

  function bindDrag(handleEl, onClickOnly) {
    if (!handleEl) return;
    let startX = 0;
    let startY = 0;
    let origRight = 0;
    let origBottom = 0;
    let moved = false;
    let dragging = false;

    handleEl.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('button, select, input')) return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const vw = window.innerWidth || 1280;
      const shadow = hostEl && hostEl._shadow;
      const wrap = shadow && shadow.querySelector('.wrap');
      if (state.open && wrap) {
        const curR = parseFloat(wrap.style.right);
        const curB = parseFloat(wrap.style.bottom);
        origRight = Number.isFinite(curR) ? curR : pos.right;
        origBottom = Number.isFinite(curB) ? curB : pos.bottom;
      } else if (!state.open && pos.dock === 'left') {
        origRight = vw - 38;
        origBottom = pos.bottom;
      } else if (!state.open && pos.dock === 'right') {
        origRight = 0;
        origBottom = pos.bottom;
      } else {
        origRight = pos.right;
        origBottom = pos.bottom;
      }
      try { handleEl.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
    });

    handleEl.addEventListener('pointermove', e => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      pos.dock = '';
      pos.right = origRight - dx;
      pos.bottom = origBottom - dy;
      const shadow = hostEl && hostEl._shadow;
      const mini = shadow && shadow.querySelector('.mini');
      if (mini) mini.classList.remove('dock-right', 'dock-left');
      applyWrapPosition();
    });

    const finish = e => {
      if (!dragging) return;
      dragging = false;
      try { handleEl.releasePointerCapture(e.pointerId); } catch {}
      if (!moved) {
        if (onClickOnly) onClickOnly();
        return;
      }
      const vw = window.innerWidth || 1280;
      if (!state.open) {
        if (pos.right <= 14) {
          pos.right = 0;
          pos.dock = 'right';
        } else if (pos.right >= vw - 52) {
          pos.right = vw - 38;
          pos.dock = 'left';
        } else {
          pos.dock = '';
        }
      }
      savePos(pos);
      render();
    };

    handleEl.addEventListener('pointerup', finish);
    handleEl.addEventListener('pointercancel', finish);
  }

  function truncateLabel(s, maxLen) {
    const clean = String(s || '').trim();
    return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen)}…`;
  }

  const GROUPS = {
    fulltext: '正文', peer_review: '同行评议', table: '补充表格', supplement: '补充材料',
    methods: '补充方法', reporting: '报告摘要', archive: '数据压缩包', video: '视频', figure: '图片'
  };
  function groupKey(it) {
    if (it.kind === 'fulltext') return 'fulltext';
    if (it._isImage || ['figure', 'wechat_figure'].includes(it.roleHint)) return 'figure';
    if (it._isArchive || ARCHIVE_SUPP_EXT_RE.test(it.fileName)) return 'archive';
    if (/\.(mp4|mov|webm|avi|mpe?g|m4v)(?:[?#]|$)/i.test(it.fileName) || /^video\b/i.test(it.label)) return 'video';
    if (/reporting summary/i.test(it.label)) return 'reporting';
    if (/supplement(?:ary|al)? methods/i.test(it.label)) return 'methods';
    return ['table','peer_review'].includes(it.roleHint) ? it.roleHint : 'supplement';
  }
  function prefer(selection,key) {
    return selection[key] ?? !['archive','figure','video'].includes(key);
  }
  function selectMissing(items, matched, selection = loadPrefs().selection) {
    const files = (matched?.files || []).filter(f => f.kind !== 'fulltext');
    const names = new Set(files.map(f => String(f.title || '').toLowerCase()).filter(Boolean));
    const keys = new Set(files.map(f => canonicalSuppKey(f.title || '',f.note || '')).filter(Boolean));
    let autoCount = 0;
    for (const it of items) {
      const group = groupKey(it);
      it.alreadyStored = group === 'fulltext' ? !!matched?.hasMainPdf :
        names.has((it.fileName || '').toLowerCase()) || keys.has(canonicalSuppKey(it.url || it.fileName,it.label));
      if (it.alreadyStored) it.checked = false;
      else if (it.choice != null) it.checked = it.choice;
      else {
        it.checked = prefer(selection,group) && (group === 'fulltext' || autoCount < 12);
        if (it.checked && group !== 'fulltext') autoCount++;
      }
    }
  }

  function rescan(reset = false) {
    state.initializedGroups = false;
    const prev = new Map(state.items.map(it=>[dedupeUrlKey(it.url || it.fileName),it]));
    if (state.viewUrl && state.viewUrl !== barePageUrl(location.href)) reset = true;
    const meta = !reset && state.meta?.manual ? state.meta : collectMetadata();
    const items = scanCandidates(meta);
    if (!reset) {
      for (const it of items) {
        const before = prev.get(dedupeUrlKey(it.url || it.fileName));
        if (before) { it.choice = before.choice; it.note = before.note; }
      }
      items.push(...state.items.filter(it=>/^(custom|local)-/.test(it.id)));
    }
    state.meta = meta;
    state.viewUrl = barePageUrl(location.href);
    state.items = items;
    if (reset) {
      state.selectedLibrary = meta.originLibrary || '';
      state.ocr = [];
      state.folded.clear();
      state.editIdentity = !!meta.needsIdentity;
      state.statusText = '';
      state.guideMode = '';
    }
    state.scanId = newRunId();
    state.matched = null;
    return refreshStatus();
  }

  function newRunId() {
    return globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function mountUi(forceOpen) {
    if (!forceOpen && !shouldAutoMount()) {
      if (hostEl) {
        hostEl.remove();
        hostEl = null;
      }
      return;
    }
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = 'wisp-study-bridge-root';
      document.documentElement.appendChild(hostEl);
      const shadow = hostEl.attachShadow({ mode: 'open' });
      hostEl._shadow = shadow;
    }
    state.hiddenForPage = false;
    state.closeMenuOpen = false;
    if (forceOpen) state.open = true;
    if (!state.busy) rescan(true);
    else render();
  }

  // A query belongs to exactly one selection. Older responses cannot revive a stale target.
  async function refreshStatus(libOverride = '', afterRun = false) {
    if (state.busy && !afterRun) return;
    const revision = ++state.revision;
    const meta = state.meta;
    const library = libOverride || state.selectedLibrary;
    state.pending = true;
    state.online = false;
    state.connectionError = '';
    state.matched = null;
    if (!afterRun) { state.statusText = ''; state.guideMode = ''; }
    render();
    try {
      const s = await bridgeGetStatus(meta, library);
      if (revision !== state.revision || state.meta !== meta) return;
      state.bridgeAlive = true;
      state.libraries = s.libraries || [];
      state.bridgeVersion = s.bridgeVersion;
      state.wispVersion = s.wispVersion;
      const target = s.defaultLibrary;
      if (!target || (library && target !== library)) throw new Error('请重新选择可用的目标库');
      state.selectedLibrary = target;
      if (meta.originPaper && meta.originLibrary === target && meta.originPaper !== s.matched?.id) {
        throw new Error('此前关联的论文与查询结果不同，请重新确认论文。');
      }
      state.matched = s.matched;
      state.online = true;
      saveRecentPaperCtx(meta, state.items, target, s.matched);
      selectMissing(state.items,s.matched);
      if (!state.initializedGroups || afterRun) {
        for (const group of Object.keys(GROUPS)) {
          const members = state.items.filter(it => groupKey(it) === group);
          if (members.length && members.every(it => it.alreadyStored)) state.folded.add(group);
          else state.folded.delete(group);
        }
        state.initializedGroups = true;
      }
      if (!afterRun && !state.items.some(it=>it.error)) {
        const files = s.matched?.files || [];
        state.ocr = files.filter(f=>f.textError || state.ocr.includes(f.title)).map(f=>f.title);
      }
    } catch (err) {
      if (revision !== state.revision || state.meta !== meta) return;
      state.online = false;
      if (err.bridgeOffline || err.bridgeResponded) {
        state.bridgeAlive = !!err._bridgeOnline;
        state.connectionError = err.message;
        if (!state.bridgeAlive) {
          state.libraries = [];
          state.bridgeVersion = state.wispVersion = '';
        }
      } else {
        state.statusTone = 'err';
        state.statusText = err.message || '查询失败，请重试';
      }
    } finally {
      if (revision === state.revision && state.meta === meta) { state.pending = false; render(); }
    }
  }

  async function associatePaper(input) {
    if (state.busy) return;
    const value = input.trim();
    const doi = extractDoiFromText(value);
    const pmid = value.match(/^(?:PMID\s*:?\s*)?(\d{5,12})$/i)?.[1] || '';
    const title = doi || pmid ? '' : value;
    if (!doi && !pmid && (assetTitle(title) || /^https?:/i.test(title) || title.length < (/[\u4e00-\u9fff]/.test(title) ? 2 : 6))) {
      state.statusTone = 'warn'; state.statusText = '请输入 DOI、PMID 或完整论文标题。'; render(); return;
    }
    const { pdfTab, attachment, fileRole, fileLabel } = state.meta;
    state.meta = { doi, pmid, title, pdfTab, attachment, fileRole, fileLabel, manual: true,
      url: doi ? doiToResolverUrl(doi) : pmid ? 'https://pubmed.ncbi.nlm.nih.gov/' + pmid + '/' : '' };
    state.editIdentity = false;
    state.initializedGroups = false;
    state.scanId = newRunId();
    state.ocr = [];
    await refreshStatus();
    if (state.matched && state.meta.manual) {
      state.meta.title = state.matched.title;
      state.meta.doi ||= state.matched.doi || '';
      state.meta.pmid ||= state.matched.pmid || '';
      render();
    }
  }

  function formatSize(bytes) {
    return bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
  }

  function estimateBytes(it) {
    if (it.localBytes) return it.localBytes.length;
    const match = it.label.match(/(\d+(?:\.\d+)?)\s*([kmg])i?b\b/i);
    return match ? Math.ceil(Number(match[1]) * (1024 ** ('kmg'.indexOf(match[2].toLowerCase()) + 1))) : 0;
  }

  function showProgress(job) {
    const el = hostEl?._shadow?.getElementById('wisp-progress');
    if (!el || !job.controller) return;
    const elapsed = Math.floor((Date.now()-job.startedFile)/1000);
    el.textContent = `${formatSize(job.loaded)}${job.total ? ' / ' + formatSize(job.total) : ''} · 已等待 ${elapsed} 秒`;
  }

  function stopDownload(cancelAll) {
    const job = state.run;
    if (!job) return;
    if (cancelAll) job.cancelled = true;
    job.controller?.abort(stopError(cancelAll?'cancelled':'skipped',cancelAll?'已取消':'手动跳过'));
  }

  async function downloadFile(job, it) {
    if (it.localBytes) {
      const bytes = it.localBytes;
      checkLength(bytes.length);
      return { bytes, finalUrl:it.url || job.paper.url,
        trace:{ok:true, via:it.viaHint || 'local-file', sizeBytes:bytes.length, retries:0, elapsedMs:0} };
    }
    const controller = job.controller = new AbortController();
    job.startedFile = Date.now();
    job.loaded = 0;
    job.total = estimateBytes(it);
    const timer = setTimeout(()=>controller.abort(stopError('timeout','下载超时，请重试或选择已下载文件')), DOWNLOAD_TIMEOUT);
    const tick = setInterval(()=>showProgress(job), 500);
    render();
    try {
      const result = await fetchItemWithFallbacks(it, note=>{
        state.statusText = note;
        render();
      },job.interstitials, {
        signal: controller.signal,
        progress(loaded,total) {
          job.loaded = loaded;
          job.total = total || job.total;
          if (loaded > MAX_RAW_BYTES) controller.abort(stopError('too_large','文件过大，请单独在 Wisp 导入'));
        }
      });
      controller.signal.throwIfAborted();
      result.trace.elapsedMs = Math.max(1, Date.now() - job.startedFile);
      return result;
    } finally {
      clearTimeout(timer); clearInterval(tick); job.controller = null;
    }
  }

  function taskDiagnostics(job, stage) {
    return {
      runId:job.id, scriptVersion:SCRIPT_VERSION, stage, batch:job.batch,
      candidateCount:job.count, selectedCount:job.chosen.length, matchedBy:job.matchedBy,
      hasMain:job.hasMain, missingCount:job.remaining.size, sourcePageUrl:job.page,
      elapsedMs:Date.now()-job.started
    };
  }

  function taskEvent(job, event, extra = {}) {
    return bridgePostLog({
      event, ...taskDiagnostics(job,event), pageUrl:job.paper.url || job.page, paperTitle:job.paper.title,
      libraryId:job.libraryId, libraryName:job.libraryName, paperId:job.paperId, doi:job.paper.doi, pmid:job.paper.pmid,
      wispVersion:job.wispVersion, ...extra
    });
  }

  async function commitBatch(job) {
    if (job.cancelled) return;
    state.statusText = `正在写入「${job.libraryName}」 · 第 ${++job.batch} 批`;
    render();
    const res = await bridgePostIngest({
      libraryId:job.libraryId, paperId:job.paperId, lookupMetadata:!job.paper.isWechat,
      paper:job.paper, files:job.files, clientTraces:job.traces, diagnostics:taskDiagnostics(job,'ingest')
    });
    if (res.libraryId !== job.libraryId || !res.paperId || (job.paperId && res.paperId !== job.paperId)) {
      throw new Error('接收端返回的目标与预期不同，已停止后续提交，请核对文献库。');
    }
    job.paperId = res.paperId;
    job.added ||= res.paperAdded;
    job.inbox ||= res.inInbox;
    job.saved.push(...res.saved);
    job.skipped += res.skipped.length;
    job.hasMain ||= [...res.saved,...res.skipped].some(f=>f.kind === 'fulltext');
    const unconfirmed = res.saved.length + res.skipped.length + res.failed.length !== job.files.length;
    for (const [idx,file] of job.files.entries()) {
      const it = job.pendingItems[idx];
      const err = res.failed.find(f=>f.url === file.url || f.fileName === file.fileName);
      if (err || unconfirmed) {
        job.failures.set(it.id, err?.reason || '接收端未确认文件，请刷新核对');
      } else {
        job.remaining.delete(it.id);
        job.failures.delete(it.id);
      }
    }
    job.pendingItems=[]; job.files=[]; job.traces=[]; job.bytes=0;
  }

  async function runIngest(retryId = '') {
    if (state.busy || state.pending || !state.online || !state.selectedLibrary) return;
    const warn = text => { state.statusTone='warn'; state.statusText=text; render(); };
    if (state.meta.needsIdentity) return warn('请先关联论文。');
    if (state.viewUrl && barePageUrl(location.href) !== state.viewUrl) return warn('当前页面已变化，请重新扫描。');
    if (state.matched?.inTrash) return warn('该篇在回收站中，请先在 Wisp Study 恢复。');
    if (isWechatArticlePage() && !state.meta.manual) {
      const bundle = collectWechatMetadataAndContent();
      if (bundle.meta.url !== state.meta.url) return warn('页面已经变化，请重新扫描。');
      state.meta = bundle.meta;
      const article = state.items.find(it=>it.id==='wechat-md');
      if (article) article.localBytes = new TextEncoder().encode(bundle.fullMarkdown);
    }
    const chosen = state.items.filter(it=>retryId ? it.id===retryId && !it.alreadyStored : it.checked).map(it=>({...it, fallbackUrls:[...(it.fallbackUrls||[])]}));
    if (!chosen.length && (state.matched || retryId)) return warn('请选择尚未保存的文件。');
    const libraryId=state.selectedLibrary;
    const job = state.run = {
      id:state.scanId || newRunId(), page:location.href, started:Date.now(), paper:{...state.meta}, chosen, libraryId,
      libraryName:state.libraries.find(l=>l.id===libraryId)?.name || '目标库',
      paperId:state.matched?.id || '', matchedBy:state.matched?.matchedBy || '', hasMain:!!state.matched?.hasMainPdf,
      count:state.items.length, wispVersion:state.wispVersion, controller:null, interstitials:new Set(),
      failures:new Map(), remaining:new Set(chosen.map(it=>it.id)), pendingItems:[], saved:[], skipped:0,
      files:[], traces:[], bytes:0, batch:0
    };
    state.scanId=newRunId();
    ++state.revision;
    state.busy=true;
    state.statusTone='muted'; state.statusText=`准备写入「${job.libraryName}」`;
    state.guideMode='';
    render();
    try {
      await taskEvent(job,'run_start');
      let prev=0;
      for (const [idx,it] of chosen.entries()) {
        if (job.cancelled) break;
        if (prev && !it.localBytes) await sleep(prev>5*1048576?1500:900);
        if (job.cancelled) break;
        state.statusText=`(${idx+1}/${chosen.length}) ${it.label}`;
        const started = Date.now();
        let fetched;
        try {
          fetched = await downloadFile(job,it);
        } catch (err) {
          prev=0;
          const failed = { ...err._trace, ok:false, label:it.label, roleHint:it.roleHint,
            requestedUrl:err._trace?.requestedUrl || it.url,
            errorKind:err._shortCircuited?'skipped_host':err._kind || 'network',
            elapsedMs:err._shortCircuited?0:Math.max(1,Date.now()-started),error:err.message };
          job.traces.push(failed);
          job.failures.set(it.id,err.message);
          if (err._kind==='download_interstitial') state.guideMode='interstitial';
          continue;
        }
        const {bytes,finalUrl,trace} = fetched;
        if (job.cancelled) break;
        if (job.files.length && job.bytes + bytes.length > BATCH_BYTES) await commitBatch(job);
        if (job.cancelled) break;
        prev = it.localBytes ? 0 : bytes.length;
        job.traces.push({...trace,label:it.label,roleHint:it.roleHint});
        job.files.push({
          url:finalUrl || it.url, fileName:it.localBytes ? it.fileName : guessFileName(finalUrl || it.url,it.fileName || it.label),
          kind:it.kind, roleHint:it.roleHint, linkText:it.label, note:it.note || '', dataBase64:bytesToBase64(bytes)
        });
        job.pendingItems.push(it);
        job.bytes+=bytes.length;
        if (job.bytes >= BATCH_BYTES || job.files.length >= 6 || it.kind==='fulltext') await commitBatch(job);
      }
      if (!job.cancelled && (job.files.length || job.traces.length || !job.batch)) await commitBatch(job);
      if (job.cancelled) await taskEvent(job,'cancelled',{clientTraces:job.traces.filter(t=>!t.ok)});
      else await taskEvent(job,'run_end');
    } catch (err) {
      job.error = err.message || '写入中断';
      if (!err.logged) await taskEvent(job,'ingest_error',{error:job.error,clientTraces:job.traces});
      for (const it of job.pendingItems) job.failures.set(it.id, '写入未确认，请先核对库中的文件');
    } finally {
      state.ocr = [...new Set([...state.ocr,...job.saved.filter(f=>f.textError).map(f=>f.fileName)])];
      for (const it of state.items) {
        if (!chosen.some(c=>c.id===it.id)) continue;
        it.error = job.failures.get(it.id) || '';
        if (!job.remaining.has(it.id)) it.choice=false;
      }
      const moved = barePageUrl(location.href)!==barePageUrl(job.page);
      if (!moved) await refreshStatus(job.libraryId,true);
      state.busy=false;
      state.run=null;
      const msg = job.cancelled?'已取消，已提交的批次保留':job.error || (job.added?'已新建入库':'已在库中');
      const pages = job.saved.find(f=>f.kind==='fulltext')?.pages;
      state.statusTone = job.error?'err':job.cancelled||job.remaining.size||state.ocr.length||!state.online?'warn':'ok';
      state.statusText=`${msg} · ${job.libraryName}${job.inbox?'（筛选）':''} · 新增 ${job.saved.length}，已存 ${job.skipped}，未完成 ${job.remaining.size}${pages?' · 正文 '+pages+' 页':''}${state.online?'':' · 请刷新核对状态'}`;
      if (moved && hostEl && isScholarlyPage() && shouldAutoMount()) rescan(true);
      else render();
    }
  }

  function addCustomUrl(rawText, asKind) {
    const urls = (rawText || '').split(/\s+/).map(s => s.trim()).filter(s => /^https?:\/\//i.test(s));
    if (!urls.length) return false;
    if (asKind === 'fulltext') {
      state.items.forEach(x => {
        if (x.kind === 'fulltext') x.choice = x.checked = false;
      });
    }
    for (const u of urls) {
      const role = asKind === 'fulltext' && !isSupplementUrl(u) ? 'fulltext' : classifyLink(u, '', '');
      state.items.push({
        choice: true,
        id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        url: normalizeWileyPdf(u),
        fallbackUrls: [],
        fileName: guessFileName(u, ''),
        label: guessFileName(u, u),
        kind: role === 'fulltext' ? 'fulltext' : 'supplement',
        roleHint: role,
        note: '',
        checked: true
      });
    }
    state.listFolded = false;
    return true;
  }

  async function addLocalFiles(fileList) {
    const files = Array.from(fileList || []).filter(f => f && f.size > 0);
    if (!files.length) return false;
    let assignedMain = !!(state.matched && state.matched.hasMainPdf)
      || state.items.some(x => x.kind === 'fulltext' && x.localBytes && x.checked && x.roleHint !== 'wechat_article');

    const previous = state.items;
    for (const f of files) {
      if (f.size > MAX_RAW_BYTES) { state.statusTone='warn'; state.statusText='单个文件超过 144 MiB，请在 Wisp 中单独导入。'; return true; }
      const buf = await f.arrayBuffer();
      if (state.items !== previous || state.busy) return false;
      const bytes = new Uint8Array(buf);
      const role = classifyLink(f.name, f.name, '');
      const looksSuppName = /(supp|mmc\d|moesm|table|appendix|peer|review)/i.test(f.name);
      const asMain = !assignedMain && /\.(pdf|md|markdown)$/i.test(f.name) && role !== 'peer_review' && !looksSuppName;
      if (asMain) {
        assignedMain = true;
        state.items.forEach(x => {
          if (x.roleHint === 'wechat_article' && /\.pdf$/i.test(f.name)) {
            x.kind = 'supplement';
          } else if (x.kind === 'fulltext' && !x.localBytes) {
            x.choice = x.checked = false;
          }
        });
      }
      state.items.push({
        choice: true,
        id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        url: '',
        fallbackUrls: [],
        localBytes: bytes,
        fileName: f.name,
        label: `${f.name} (本地)`,
        kind: asMain ? 'fulltext' : 'supplement',
        roleHint: asMain ? 'fulltext' : role,
        note: '',
        checked: true
      });
    }
    state.listFolded = false;
    state.statusTone = 'muted';
    state.statusText = `已载入 ${files.length} 个本地文件，点下方「一键送入 Wisp Study」即可入库。`;
    return true;
  }

  function itemMarkup(it,idx) {
    const disabled = state.busy || state.pending || it.alreadyStored;
    const isMain = it.kind==='fulltext';
    const canOpen=/^https?:\/\//i.test(it.url);
    return `<div class="item">
      <label class="item-top">
        <input type="checkbox" class="wisp-chk" data-idx="${idx}" ${it.checked?'checked':''} ${disabled?'disabled':''}>
        <span class="item-label" title="${escapeAttr(it.label+'\n'+it.fileName)}">${escapeHtml(it.label)}</span>
        ${it.alreadyStored?'<span class="stored">✓ 已存</span>':''}
      </label>
      ${!isMain && it.checked?`<input class="note-in wisp-note" type="text" data-idx="${idx}" value="${escapeAttr(it.note)}" placeholder="备注 · 默认使用原文说明" ${disabled?'disabled':''}>`:''}
      ${it.error&&!it.alreadyStored?`<div class="problem">${escapeHtml(it.error)}
        <div class="actions"><button class="link-btn retry" data-idx="${idx}">仅重试此文件</button>
          ${canOpen?`<a class="link-btn" href="${escapeAttr(it.url)}" target="_blank" rel="noopener noreferrer">打开${isMain?'正文':'附件'}</a>`:''}
          <button class="link-btn local-repair" data-idx="${idx}">选本地文件</button>
          <button class="link-btn link-repair" data-idx="${idx}">粘贴链接</button>
        </div></div>`:''}
    </div>`;
  }

  function groupedItems() {
    return Object.entries(GROUPS).map(([key,name])=>{
      const items=state.items.filter(it=>groupKey(it)===key);
      if (!items.length) return '';
      const held=items.filter(it=>it.alreadyStored).length;
      const selected=items.filter(it=>it.checked).length;
      const bytes=items.reduce((sum,it)=>sum+estimateBytes(it),0);
      const collapsed=state.folded.has(key);
      return `<section><div class="group-head">
        <button class="group-toggle" data-key="${key}">${collapsed?'▸':'▾'} ${name}　${held}/${items.length} 已存 ${bytes?' · 约 '+formatSize(bytes):''}</button>
        ${held<items.length?`<button class="link-btn group-select" data-key="${key}">${selected===items.length-held?'取消':'选缺失'}</button>`:''}
      </div>${collapsed?'':items.map(it=>itemMarkup(it,state.items.indexOf(it))).join('')}</section>`;
    }).join('');
  }

  function selectionMarkup(prefs) {
    return `<div class="actions">
      <button class="link-btn" id="select-missing">仅选缺失</button>
      <button class="link-btn" id="select-none">全不选</button>
      <button class="link-btn" id="expand-all">全部展开</button>
      <button class="link-btn" id="select-prefs">${state.showPrefs?'收起偏好':'选择偏好'}</button>
    </div>${state.showPrefs?`<div class="selection-prefs">${Object.entries(GROUPS).map(([key,name])=>`<label><input type="checkbox" class="select-pref" data-key="${key}" ${prefer(prefs.selection,key)?'checked':''}>${name}</label>`).join('')}
    <small>自动勾选前 12 份缺失附件，保留手动选择。</small></div>`:''}`;
  }

  function render() {
    const shadow = hostEl && hostEl._shadow;
    if (!shadow) return;
    if (state.hiddenForPage) {
      shadow.innerHTML = '';
      return;
    }

    const prefs = loadPrefs();
    const siteKey = currentSiteKey();
    const siteLabel = formatSiteLabel(siteKey);
    const siteDisabled = Boolean(siteKey && prefs.disabledHosts.includes(siteKey));

    const meta = state.meta || {};
    const checkedCount = state.items.filter(x => x.checked).length;
    const totalCount = state.items.length;
    const storedCount = state.items.filter(it=>it.alreadyStored).length;
    const oldListScroll = shadow.querySelector('.list')?.scrollTop || 0;
    const oldScroll = shadow.querySelector('.body')?.scrollTop || 0;
    const customDraft = shadow.getElementById('wisp-custom-url')?.value || '';
    const identityDraft = shadow.getElementById('identity-value')?.value || '';
    let tipSummary = `识别到 ${totalCount} 个可抓文件`;
    if (state.online && state.matched) {
      const heldTag = state.matched.hasMainPdf
        ? (meta.isWechat ? '已在库(已有全文)' : '已在库(已有PDF)')
        : (meta.isWechat ? '已在库(缺全文)' : '已在库(缺PDF)');
      tipSummary = `${heldTag} · ${tipSummary}`;
    } else if (!state.online) {
      tipSummary = state.pending ? '正在查询文献库…' : state.connectionError || state.statusText || '尚未连接文献库';
    }
    tipSummary += '\n左键展开面板 · 右键打开关闭/禁用选项 · 按住可拖动（拖到边缘自动贴边隐身）';

    const dotColor = !state.online ? '#a8a29e' : (state.matched ? '#1d8348' : '#2563eb');
    const toneColor = state.statusTone === 'ok' ? '#1d6b46' : state.statusTone === 'err' ? '#b91c1c' : state.statusTone === 'warn' ? '#b45309' : '#78716c';
    const dockClass = !state.open && pos.dock ? `dock-${pos.dock}` : '';

    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap { position: fixed; right: 16px; bottom: 24px; z-index: 2147483646; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; font-size: 12.5px; color: #1c1917; }
        .mini { position: relative; width: 36px; height: 36px; border-radius: 999px; background: rgba(250, 249, 246, 0.92); backdrop-filter: blur(6px); border: 1px solid #d6d3cd; box-shadow: 0 3px 12px rgba(0,0,0,0.12); display: flex; align-items: center; justify-content: center; cursor: grab; user-select: none; touch-action: none; opacity: 0.62; transition: opacity 0.18s, transform 0.18s, border-color 0.18s; }
        .mini:hover { opacity: 1; border-color: #1d6b46; transform: scale(1.04); }
        .mini:active { cursor: grabbing; }
        .mini.dock-right { border-top-right-radius: 0; border-bottom-right-radius: 0; border-right: none; transform: translateX(18px); opacity: 0.45; }
        .mini.dock-right:hover { transform: translateX(0); opacity: 1; }
        .mini.dock-left { border-top-left-radius: 0; border-bottom-left-radius: 0; border-left: none; transform: translateX(-18px); opacity: 0.45; }
        .mini.dock-left:hover { transform: translateX(0); opacity: 1; }
        .mini-w { font-weight: 700; font-size: 14px; color: #1c1917; letter-spacing: -0.5px; }
        .mini-dot { position: absolute; left: 3px; top: 3px; width: 8px; height: 8px; border-radius: 50%; background: ${dotColor}; border: 1.5px solid #faf9f6; }
        .mini-count { position: absolute; right: -4px; top: -5px; min-width: 15px; height: 15px; padding: 0 3px; border-radius: 999px; background: #1d6b46; color: #fff; font-size: 10px; font-weight: 600; display: flex; align-items: center; justify-content: center; box-shadow: 0 1px 4px rgba(0,0,0,0.18); }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: ${dotColor}; flex: none; }
        .card { width: min(366px, calc(100vw - 26px)); max-height: min(680px, 88vh); display: flex; flex-direction: column; background: #faf9f6; border: 1px solid #d6d3cd; border-radius: 11px; box-shadow: 0 10px 30px rgba(0,0,0,0.16); overflow: hidden; }
        .head { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; border-bottom: 1px solid #e7e5e0; background: #f4f2ed; cursor: grab; user-select: none; touch-action: none; }
        .head:active { cursor: grabbing; }
        .head-title { font-weight: 600; font-size: 12.5px; display: flex; align-items: center; gap: 6px; }
        .grip { color: #a8a29e; font-size: 13px; letter-spacing: -1px; margin-right: 1px; }
        .head-actions { display: flex; align-items: center; gap: 2px; }
        .icon-btn { border: none; background: transparent; color: #57534e; cursor: pointer; padding: 2px 6px; border-radius: 5px; font-size: 12px; line-height: 1.3; }
        .icon-btn:hover { background: #e7e5e0; color: #1c1917; }
        .back-btn { font-size: 11.5px; font-weight: 500; padding: 2px 7px; color: #44403c; }
        .body { padding: 10px 11px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
        .row { display: flex; align-items: center; gap: 6px; }
        select, input[type="text"] { flex: 1; min-width: 0; padding: 4px 7px; border: 1px solid #d6d3cd; border-radius: 6px; background: #fff; font-size: 12px; color: #1c1917; outline: none; }
        select:focus, input[type="text"]:focus { border-color: #1d6b46; }
        .pref-banner { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px; border-radius: 6px; background: #fef3c7; border: 1px solid #fde68a; color: #92400e; font-size: 11px; line-height: 1.35; }
        .link-btn { border: none; background: transparent; color: #1d6b46; font-size: 11px; font-weight: 600; cursor: pointer; padding: 0; flex: none; text-decoration: underline; }
        .link-btn:hover { color: #165437; }
        .meta-box { padding: 6px 8px; border-radius: 7px; background: #f1efe9; font-size: 11.5px; line-height: 1.4; color: #44403c; }
        .meta-title { font-weight: 600; color: #1c1917; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .pub-link { display: inline-flex; align-items: center; gap: 3px; color: #1d6b46; font-weight: 600; text-decoration: none; font-size: 11.5px; }
        .pub-link:hover { text-decoration: underline; color: #165437; }
        .fold-bar { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; color: #57534e; cursor: pointer; user-select: none; padding: 2px 1px; }
        .fold-bar:hover { color: #1c1917; }
        .body > * { flex-shrink: 0; }
        .group-head, .actions { display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap; }
        .group-head { padding:3px 0; }
        .group-toggle { border:none; padding:3px 0; background:none; color:#315446; font-weight:600; cursor:pointer; font-size:11.5px; }
        .stored { color:#1d6b46; font-size:11px; }
        .problem { font-size:11px; color:#934609; background:#fff7df; padding:6px; border-radius:6px; overflow-wrap:anywhere; }
        .problem .actions { margin-top:5px; }
        .selection-prefs { display:grid; grid-template-columns:repeat(3,1fr); gap:5px; font-size:11px; }
        .selection-prefs label { display:flex; align-items:center; }
        .selection-prefs small { grid-column:1/-1; color:#78716c; }
        .completion { border:none; width:100%; height:5px; accent-color:#1d6b46; display:block; }
        .body input[type=checkbox] { accent-color:#1d6b46; }
        .body button:disabled { opacity:.6; cursor:default; }
        .list { display: flex; flex-direction: column; gap: 5px; max-height: 245px; overflow-y: auto; padding-right: 2px; }
        .item { margin-bottom:3px; display: flex; flex-direction: column; gap: 3px; padding: 5px 7px; border: 1px solid #e7e5e0; border-radius: 7px; background: #fff; }
        .item-top { display: flex; align-items: center; gap: 6px; cursor: pointer; }
        .item-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
        .badge { flex: none; padding: 1px 5px; border-radius: 4px; font-size: 10.5px; font-weight: 500; }
        .note-in { font-size: 11px !important; padding: 2px 5px !important; color: #57534e !important; }
        .add-box { display: flex; gap: 4px; padding-top: 4px; border-top: 1px dashed #d6d3cd; }
        .btn { padding: 4px 8px; border-radius: 6px; border: 1px solid #d6d3cd; background: #fff; color: #1c1917; font-size: 11.5px; cursor: pointer; font-weight: 500; flex: none; }
        .btn:hover { background: #f1efe9; }
        .btn-primary { background: #1d6b46; border-color: #1d6b46; color: #fff; width: 100%; padding: 7px 12px; font-size: 12.5px; }
        .btn-primary:hover { background: #165437; }
        .btn-primary:disabled { opacity: 0.55; cursor: default; }
        .status { font-size: 11.5px; line-height: 1.45; color: ${toneColor}; word-break: break-word; }
        .guide-box { padding: 7px 8px; border-radius: 7px; background: #fffbeb; border: 1px solid #fde68a; color: #78350f; font-size: 11.5px; line-height: 1.45; display: flex; flex-direction: column; gap: 6px; }
        .pub-cta { display: block; text-align: center; padding: 5px 8px; border-radius: 6px; background: #1d6b46; color: #fff; font-weight: 600; font-size: 11.5px; text-decoration: none; }
        .pub-cta:hover { background: #165437; }
        .quick-fold-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
        .quick-fold-btn { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 7px 9px; border-radius: 8px; border: 1px solid #cfded6; background: #f2f8f5; color: #1c1917; cursor: pointer; text-align: left; transition: background 0.15s, border-color 0.15s; }
        .quick-fold-btn:hover { background: #e6f2ec; border-color: #1d6b46; }
        .qf-title { font-size: 12px; font-weight: 600; color: #1d6b46; }
        .qf-sub { font-size: 10.5px; color: #57534e; }
        .hide-box { padding: 9px 10px; border-radius: 9px; background: #f1efe9; border: 1px solid #e4e1da; display: flex; flex-direction: column; gap: 6px; }
        .hide-box-title { font-weight: 600; font-size: 12px; color: #1c1917; margin-bottom: 1px; }
        .scope-opt { display: flex; align-items: flex-start; gap: 7px; padding: 6px 8px; border-radius: 7px; border: 1px solid transparent; background: rgba(255,255,255,0.55); cursor: pointer; transition: background 0.14s, border-color 0.14s; }
        .scope-opt:hover { background: #fff; }
        .scope-opt.active { background: #fff; border-color: #1d6b46; box-shadow: 0 1px 3px rgba(0,0,0,0.04); }
        .scope-opt input[type="radio"] { margin: 2px 0 0 0; accent-color: #1d6b46; cursor: pointer; flex: none; }
        .scope-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
        .scope-name { font-size: 12px; font-weight: 500; color: #1c1917; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
        .scope-desc { font-size: 10.5px; color: #78716c; line-height: 1.35; }
        .host-pill { display: inline-block; max-width: 176px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 5px; border-radius: 4px; background: #e7e5e0; color: #44403c; font-size: 10.5px; font-weight: 500; }
        .hide-actions { display: flex; align-items: center; gap: 6px; margin-top: 3px; }
        .btn-hide-confirm { background: #44403c; border-color: #44403c; color: #fff; font-weight: 600; }
        .btn-hide-confirm:hover { background: #292524; border-color: #292524; }
        .disabled-summary { padding: 7px 8px; border-radius: 7px; background: #fff; border: 1px solid #e7e5e0; font-size: 11px; color: #57534e; display: flex; flex-direction: column; gap: 5px; }
        .host-chips { display: flex; flex-wrap: wrap; gap: 4px; }
        .host-chip { display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; border-radius: 999px; background: #f1efe9; color: #44403c; font-size: 10.5px; }
        .chip-del { border: none; background: transparent; color: #78716c; cursor: pointer; padding: 0 1px; font-size: 12px; line-height: 1; }
        .chip-del:hover { color: #b91c1c; }
      </style>
      <div class="wrap">
        ${!state.open ? `
          <div class="mini ${dockClass}" id="wisp-mini" title="${escapeAttr(tipSummary)}">
            <span class="mini-dot"></span>
            <span class="mini-w">W</span>
            ${checkedCount > 0 ? `<span class="mini-count">${checkedCount}</span>` : ''}
          </div>
        ` : state.closeMenuOpen ? `
          <div class="card" id="wisp-close-card">
            <div class="head" id="wisp-drag-head" title="按住此处可任意拖动面板位置">
              <div class="head-title"><span class="grip">⠿</span><span class="dot"></span><span>关闭与隐藏选项</span></div>
              <div class="head-actions">
                <button type="button" class="icon-btn back-btn" id="wisp-close-back" title="返回入库面板 (Esc)">← 返回</button>
              </div>
            </div>
            <div class="body">
              <div class="quick-fold-grid">
                <button type="button" class="quick-fold-btn" id="wisp-opt-collapse">
                  <span class="qf-title">— 收起为小圆标</span>
                  <span class="qf-sub">保留悬浮球，随时点开</span>
                </button>
                <button type="button" class="quick-fold-btn" id="wisp-opt-dock">
                  <span class="qf-title">⇥ 贴边半隐身</span>
                  <span class="qf-sub">吸附侧边不遮挡视线</span>
                </button>
              </div>
              <div class="hide-box">
                <div class="hide-box-title">隐藏悬浮球</div>
                <label class="scope-opt ${state.closeScope === 'page' ? 'active' : ''}">
                  <input type="radio" name="wisp-close-scope" value="page" ${state.closeScope === 'page' ? 'checked' : ''} />
                  <div class="scope-text">
                    <div class="scope-name">本次关闭直到下次访问</div>
                    <div class="scope-desc">仅当前页隐藏，刷新或新开文献页自动恢复</div>
                  </div>
                </label>
                <label class="scope-opt ${state.closeScope === 'site' ? 'active' : ''}">
                  <input type="radio" name="wisp-close-scope" value="site" ${state.closeScope === 'site' ? 'checked' : ''} />
                  <div class="scope-text">
                    <div class="scope-name"><span>当前网站禁用</span><span class="host-pill" title="${escapeAttr(siteLabel)}">${escapeHtml(truncateLabel(siteLabel, 28))}</span></div>
                    <div class="scope-desc">不再在此网站自动显示（可在油猴菜单开启）</div>
                  </div>
                </label>
                <label class="scope-opt ${state.closeScope === 'global' ? 'active' : ''}">
                  <input type="radio" name="wisp-close-scope" value="global" ${state.closeScope === 'global' ? 'checked' : ''} />
                  <div class="scope-text">
                    <div class="scope-name">永久禁用</div>
                    <div class="scope-desc">所有网页均不自动显示（可在油猴菜单开启）</div>
                  </div>
                </label>
                <div class="hide-actions">
                  <button type="button" class="btn" id="wisp-close-cancel" style="flex:1;padding:6px 8px;">取消</button>
                  <button type="button" class="btn btn-hide-confirm" id="wisp-close-confirm" style="flex:2;padding:6px 10px;">隐藏悬浮球</button>
                </div>
              </div>
              ${(prefs.globalAutoHide || prefs.disabledHosts.length > 0) ? `
                <div class="disabled-summary">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <span>${prefs.globalAutoHide ? '当前已开启永久禁用' : `已禁用 ${prefs.disabledHosts.length} 个网站自动显示`}</span>
                    <button type="button" class="link-btn" id="wisp-reset-prefs">全部恢复</button>
                  </div>
                  ${prefs.disabledHosts.length > 0 ? `
                    <div class="host-chips">
                      ${prefs.disabledHosts.map(h => `
                        <span class="host-chip">
                          <span>${escapeHtml(truncateLabel(formatSiteLabel(h), 24))}</span>
                          <button type="button" class="chip-del" data-host="${escapeAttr(h)}" title="恢复此网站自动显示">×</button>
                        </span>
                      `).join('')}
                    </div>
                  ` : ''}
                </div>
              ` : ''}
            </div>
          </div>
        ` : `
          <div class="card" id="wisp-dropzone">
            <div class="head" id="wisp-drag-head" title="按住此处可任意拖动面板位置">
              <div class="head-title"><span class="grip">⠿</span><span class="dot"></span><span>送入 Wisp Study</span></div>
              <div class="head-actions">
                <button class="icon-btn" id="wisp-logs" title="记录当前页扫描快照并打开诊断日志页">📋</button>
                <button class="icon-btn" id="wisp-rescan" title="展开网页补充材料区域后重新扫描">↻</button>
                <button class="icon-btn" id="wisp-dock" title="折叠并贴边半隐身">⇥</button>
                <button class="icon-btn" id="wisp-collapse" title="收起为小圆标 (Esc)">—</button>
                <button class="icon-btn" id="wisp-hide" title="关闭与隐藏选项">✕</button>
              </div>
            </div>
            <div class="body">
              ${(prefs.globalAutoHide || siteDisabled) ? `
                <div class="pref-banner">
                  <span>${prefs.globalAutoHide && siteDisabled ? '已全局及本站禁用自动显示' : prefs.globalAutoHide ? '已开启「永久禁用自动显示」' : '已在此网站禁用自动显示'}</span>
                  <button type="button" class="link-btn" id="wisp-restore-auto">恢复自动显示</button>
                </div>
              ` : ''}
              <div class="row">
                <span style="color:#57534e;flex:none;">目标库</span>
                <select id="wisp-lib" ${state.busy || !state.libraries.length ? 'disabled' : ''}>
                  ${state.libraries.length
                    ? state.libraries.map(l => `<option value="${escapeAttr(l.id)}" ${l.id === state.selectedLibrary ? 'selected' : ''}>${escapeHtml(l.name)} (${l.papers}篇)${l.active ? ' · 当前' : ''}</option>`).join('')
                    : `<option value="">${state.pending ? '正在查询文献库…' : state.bridgeAlive ? '未能查询 Wisp Study' : '未连接到 Wisp Bridge'}</option>`}
                </select>
              </div>
              ${state.connectionError ? `<div class="pref-banner" role="alert">
                <span>${escapeHtml(state.connectionError)}</span>
                <button type="button" class="link-btn" id="wisp-reconnect">重新连接</button>
              </div>` : ''}
              ${state.bridgeVersion && state.bridgeVersion!==SCRIPT_VERSION ? `<div class="problem">版本不一致 · 脚本 ${SCRIPT_VERSION} / 接收端 ${escapeHtml(state.bridgeVersion)}　<a href="${BRIDGE_BASE}/wisp-study-bridge.user.js" target="_blank" rel="noopener">检查脚本</a></div>`:''}
              <div class="meta-box">
                <div class="meta-title">${escapeHtml(meta.title || state.matched?.title || meta.doi || (meta.pmid && 'PMID '+meta.pmid) || '请先关联原论文')}</div>
                <div style="margin-top:2px;color:#78716c;">
                  ${meta.isWechat
                    ? `${escapeHtml(meta.accountName ? `公众号：${meta.accountName}` : '微信公众号')}${meta.publishDate ? ` · ${escapeHtml(meta.publishDate.slice(0, 10))}` : ''}`
                    : (meta.doi ? `DOI: ${escapeHtml(meta.doi)}` : meta.pmid ? `PMID: ${escapeHtml(meta.pmid)}` : '无 DOI / PMID')}
                  · ${state.matched
                    ? (state.matched.inTrash
                        ? `<span style="color:#b91c1c;font-weight:500;">已在回收站中（请先恢复）</span>`
                        : state.matched.inInbox
                          ? `<span style="color:#b45309;font-weight:500;">已在「筛选」中（${(state.matched.files || []).length} 个文件）</span>`
                          : `<span style="color:#1d6b46;font-weight:500;">已在库中（${(state.matched.files || []).length} 个文件）</span>`)
                    : state.pending ? '正在查询…' : meta.needsIdentity ? '等待关联' : state.online ? '库中未匹配，将新建' : '未确认'}
                  ${!meta.isWechat?'<button class="link-btn" id="edit-identity">关联论文</button>':''}
                </div>
                ${state.editIdentity?`<div class="row" style="margin:6px 0">
                  <input type="text" id="identity-value" placeholder="DOI / PMID / 完整论文标题">
                  <button id="identity-submit" class="btn">查询</button></div>
                  <div>可关联已有论文。若未匹配，请确认标识后再新建。</div>`:''}
                ${meta.pdfTab?`<div class="row" style="margin-top:4px">当前 PDF
                  <select id="pdf-role"><option value="fulltext" ${meta.attachment?'':'selected'}>论文正文</option><option value="supplement" ${meta.attachment?'selected':''}>补充材料</option></select></div>`:''}
                ${meta.publisherUrl ? `
                  <div style="margin-top:4px;">
                    <a class="pub-link" href="${escapeAttr(meta.publisherUrl)}" target="_blank" rel="noopener noreferrer" title="在新标签页打开出版社原始正文页以直接拉取全文与补充材料">
                      ↗ 出版社正文页${meta.journal ? `（${escapeHtml(truncateLabel(meta.journal, 22))}）` : ''}
                    </a>
                  </div>
                ` : ''}
                ${meta.isWechat && (meta.readMoreUrl || (meta.citedDois && meta.citedDois.length > 0)) ? `
                  <div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:8px;">
                    ${meta.readMoreUrl ? `
                      <a class="pub-link" href="${escapeAttr(meta.readMoreUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeAttr(meta.readMoreUrl)}">
                        ↗ 阅读原文
                      </a>
                    ` : ''}
                    ${meta.citedDois && meta.citedDois.length > 0 ? `
                      <a class="pub-link" href="${escapeAttr(doiToResolverUrl(meta.citedDois[0]))}" target="_blank" rel="noopener noreferrer" title="在新标签页打开推文提及的原论文">
                        ↗ 提及论文 (${escapeHtml(truncateLabel(meta.citedDois[0], 30))})
                      </a>
                    ` : ''}
                  </div>
                ` : ''}
              </div>
              ${state.busy?`<div class="guide-box">目标库 · ${escapeHtml(state.run?.libraryName || '')}
                <div id="wisp-progress"></div><div class="actions">
                ${state.run?.controller?'<button class="link-btn" id="skip-file">跳过当前文件</button>':''}
                <button class="link-btn" id="cancel-run">停止后续下载</button></div></div>`:''}
              ${totalCount?`<progress class="completion" max="${totalCount}" value="${storedCount}"></progress>`:''}
              <div class="fold-bar" id="wisp-fold-list">
                <span>${state.listFolded?'▸':'▾'} 已存 ${storedCount}/${totalCount} · 已选 ${checkedCount}</span>
                <span>${state.listFolded?'展开候选':'收起候选'}</span>
              </div>
              ${state.listFolded?'':`${selectionMarkup(prefs)}
                <div class="list">${totalCount?groupedItems():'当前页面未发现直链，可粘贴链接或拖入已下载文件。'}</div>`}
              <div class="add-box">
                <input type="text" id="wisp-custom-url" placeholder="粘贴链接，或将已下载文件拖入面板…" />
                <button class="btn" id="wisp-add-att" title="作为补充材料/同行评议加入">+附件</button>
                <button class="btn" id="wisp-add-main" title="作为正文 PDF 加入">+正文</button>
                <button class="btn" id="wisp-pick-file" title="选择本机已下载的 PDF / 补充表直接入库">📂</button>
                <input type="file" id="wisp-file-input" multiple accept=".pdf,.xlsx,.xlsm,.csv,.tsv,.docx,.pptx,.zip,.gz,.txt,.md,.png,.jpg,.jpeg,.gif,.tif,.tiff,.webp" style="display:none;" />
              </div>
              ${state.ocr.length ? `<div class="problem">已保存，文字提取异常 · 待 OCR 或核查
                ${state.ocr.map(x=>`<div>${escapeHtml(x)}</div>`).join('')}
                <button class="link-btn" id="copy-ocr">复制待 OCR 清单</button></div>` : ''}
              ${state.statusText ? `<div class="status" role="status">${escapeHtml(state.statusText)}</div>` : ''}
              ${state.guideMode === 'interstitial' ? `
                <div class="guide-box">
                  <div>${meta.publisherUrl ? '该站点的文件下载需顶层浏览器验证才放行。建议在新标签页打开出版社正文页一键补齐附件，或在网页手动下载后拖入本面板（右上角 📋 可查看诊断日志）：' : '该站点的文件下载需顶层浏览器验证才放行。请在网页手动点击下载文件后直接拖入本面板或点「📂」入库（右上角 📋 可查看诊断日志）。'}</div>
                  ${meta.publisherUrl ? `
                    <a class="pub-cta" href="${escapeAttr(meta.publisherUrl)}" target="_blank" rel="noopener noreferrer">
                      ↗ 在新标签页打开出版社正文页${meta.journal ? `（${escapeHtml(truncateLabel(meta.journal, 20))}）` : ''}
                    </a>
                  ` : ''}
                </div>
              ` : ''}
              <button class="btn btn-primary" id="wisp-send" ${state.busy || state.pending || !state.online || meta.needsIdentity || !state.selectedLibrary || state.matched?.inTrash || (state.matched && !checkedCount) ? 'disabled' : ''}>
                ${state.busy ? '正在拉取并写入…' : meta.needsIdentity?'请先关联原论文':state.matched ? checkedCount ? `补齐所选文件 (${checkedCount})` : '暂无已选缺失文件' : checkedCount?`一键送入 Wisp Study (${checkedCount})`:'仅新建文献条目'}
              </button>
            </div>
          </div>
        `}
      </div>
    `;

    applyWrapPosition();
    if (shadow.querySelector('.body')) shadow.querySelector('.body').scrollTop = oldScroll;
    if (shadow.querySelector('.list')) shadow.querySelector('.list').scrollTop = oldListScroll;

    const miniBtn = shadow.getElementById('wisp-mini');
    if (miniBtn) {
      bindDrag(miniBtn, () => {
        state.open = true;
        state.closeMenuOpen = false;
        render();
        refreshStatus();
      });
      miniBtn.oncontextmenu = e => {
        e.preventDefault();
        const latestPrefs = loadPrefs();
        const curSite = currentSiteKey();
        state.closeScope = (curSite && latestPrefs.disabledHosts.includes(curSite))
          ? 'site'
          : (latestPrefs.globalAutoHide ? 'global' : 'page');
        state.open = true;
        state.closeMenuOpen = true;
        render();
      };
    }
    const dragHead = shadow.getElementById('wisp-drag-head');
    if (dragHead) bindDrag(dragHead, null);

    const collapseBtn = shadow.getElementById('wisp-collapse');
    if (collapseBtn) collapseBtn.onclick = () => { state.open = false; state.closeMenuOpen = false; render(); };

    const dockBtn = shadow.getElementById('wisp-dock');
    if (dockBtn) dockBtn.onclick = dockToNearestEdge;

    const hideBtn = shadow.getElementById('wisp-hide');
    if (hideBtn) {
      hideBtn.onclick = () => {
        const latestPrefs = loadPrefs();
        const curSite = currentSiteKey();
        state.closeScope = (curSite && latestPrefs.disabledHosts.includes(curSite))
          ? 'site'
          : (latestPrefs.globalAutoHide ? 'global' : 'page');
        state.closeMenuOpen = true;
        render();
      };
    }

    const closeBackBtn = shadow.getElementById('wisp-close-back');
    if (closeBackBtn) closeBackBtn.onclick = () => { state.closeMenuOpen = false; render(); };

    const closeCancelBtn = shadow.getElementById('wisp-close-cancel');
    if (closeCancelBtn) closeCancelBtn.onclick = () => { state.closeMenuOpen = false; render(); };

    const optCollapseBtn = shadow.getElementById('wisp-opt-collapse');
    if (optCollapseBtn) optCollapseBtn.onclick = () => { state.open = false; state.closeMenuOpen = false; render(); };

    const optDockBtn = shadow.getElementById('wisp-opt-dock');
    if (optDockBtn) optDockBtn.onclick = dockToNearestEdge;

    shadow.querySelectorAll('input[name="wisp-close-scope"]').forEach(el => {
      el.onchange = e => {
        state.closeScope = e.target.value;
        render();
      };
    });

    const closeConfirmBtn = shadow.getElementById('wisp-close-confirm');
    if (closeConfirmBtn) {
      closeConfirmBtn.onclick = () => {
        if (state.closeScope === 'site') {
          const sKey = currentSiteKey();
          if (sKey) {
            updatePrefs(p => {
              if (!p.disabledHosts.includes(sKey)) p.disabledHosts.push(sKey);
            });
          }
        } else if (state.closeScope === 'global') {
          updatePrefs(p => { p.globalAutoHide = true; });
        }
        state.open = false;
        state.closeMenuOpen = false;
        state.hiddenForPage = true;
        render();
      };
    }

    const restoreAutoBtn = shadow.getElementById('wisp-restore-auto');
    if (restoreAutoBtn) {
      restoreAutoBtn.onclick = () => {
        const sKey = currentSiteKey();
        updatePrefs(p => {
          p.globalAutoHide = false;
          if (sKey) p.disabledHosts = p.disabledHosts.filter(h => h !== sKey);
        });
        render();
      };
    }

    const resetPrefsBtn = shadow.getElementById('wisp-reset-prefs');
    if (resetPrefsBtn) {
      resetPrefsBtn.onclick = () => {
        updatePrefs(p => {
          p.globalAutoHide = false;
          p.disabledHosts = [];
        });
        state.closeScope = 'page';
        render();
      };
    }

    shadow.querySelectorAll('.chip-del').forEach(el => {
      el.onclick = e => {
        const targetHost = e.currentTarget.dataset.host;
        if (!targetHost) return;
        updatePrefs(p => {
          p.disabledHosts = p.disabledHosts.filter(h => h !== targetHost);
        });
        if (targetHost === currentSiteKey() && state.closeScope === 'site') {
          state.closeScope = 'page';
        }
        render();
      };
    });

    const foldListBtn = shadow.getElementById('wisp-fold-list');
    if (foldListBtn) foldListBtn.onclick = () => { state.listFolded = !state.listFolded; render(); };

    const on = (id,fn) => {const el=shadow.getElementById(id); if(el) el.onclick=fn;};
    on('wisp-logs', async () => {
      await bridgePostLog({
        event:'page_snapshot', runId:state.scanId, stage:'scan', pageUrl:location.href,
        scriptVersion:SCRIPT_VERSION, wispVersion:state.wispVersion, paperTitle:state.meta?.title || '',
        libraryId:state.selectedLibrary, libraryName:state.libraries.find(l=>l.id===state.selectedLibrary)?.name,
        paperId:state.matched?.id, matchedBy:state.matched?.matchedBy, hasMain:!!state.matched?.hasMainPdf,
        doi:state.meta?.doi, pmid:state.meta?.pmid, candidateCount:totalCount,
        selectedCount:checkedCount, missingCount:totalCount-storedCount,
        candidates:state.items.map(({label,url,fileName,kind,roleHint,checked,alreadyStored})=>({label,url,fileName,kind,roleHint,checked,alreadyStored}))
      });
      window.open(`${BRIDGE_BASE}/logs`,'_blank','noopener');
    });
    on('skip-file',()=>stopDownload(false));
    on('cancel-run',()=>stopDownload(true));
    on('copy-ocr', async ()=>{
      const names=state.ocr.join('\n');
      try {await navigator.clipboard.writeText(names);state.statusText='待核查文件清单已复制';render();}
      catch {window.prompt('复制待 OCR 文件清单',names);}
    });
    if (state.busy) {
      shadow.querySelectorAll('.body input, .body select, .body button, #wisp-rescan').forEach(el=>{
        if (!['skip-file','cancel-run'].includes(el.id)) el.disabled=true;
      });
      return;
    }
    on('wisp-rescan',()=>rescan(false));
    on('wisp-reconnect',()=>refreshStatus());
    on('edit-identity',()=>{state.editIdentity=!state.editIdentity;render();});
    const identityInput=shadow.getElementById('identity-value');
    if (identityInput) {
      identityInput.value=identityDraft;
      on('identity-submit',()=>associatePaper(identityInput.value));
      identityInput.onkeydown=e=>{if(e.key==='Enter')associatePaper(identityInput.value);};
    }
    const roleControl=shadow.getElementById('pdf-role');
    if (roleControl && isSupplementUrl(location.href)) {
      roleControl.disabled = true;
      roleControl.title = '已识别为出版商附件链接，将按补充材料保存';
    }
    if (roleControl) roleControl.onchange=()=>{
      const it=state.items.find(it=>it.id==='main-pdf');
      if (!it) return;
      state.meta.attachment=roleControl.value==='supplement';
      it.kind=it.roleHint=roleControl.value;
      it.label=state.meta.attachment?guessFileName(it.url,'补充材料 PDF'):'正文 PDF';
      it.choice=true;
      selectMissing(state.items,state.matched);render();
    };
    const libSel=shadow.getElementById('wisp-lib');
    if (libSel) libSel.onchange=e=>{
      state.selectedLibrary=e.target.value;
      state.initializedGroups=false;
      state.scanId=newRunId();
      state.ocr=[];
      for (const it of state.items) {
        it.error='';
        if (!it.localBytes && !it.id.startsWith('custom-')) it.choice=undefined;
      }
      refreshStatus(state.selectedLibrary);
    };
    const selectGroup = (key,all) => {
      const group=state.items.filter(it=>!it.alreadyStored&&(!key||groupKey(it)===key));
      const next=all ?? !group.every(it=>it.checked);
      for(const it of group)it.choice=it.checked=next;
      render();
    };
    on('select-missing',()=>selectGroup('',true));
    on('select-none',()=>selectGroup('',false));
    on('expand-all',()=>{state.folded.clear();render();});
    on('select-prefs',()=>{state.showPrefs=!state.showPrefs;render();});
    shadow.querySelectorAll('.group-select').forEach(el=>el.onclick=()=>selectGroup(el.dataset.key));
    shadow.querySelectorAll('.group-toggle').forEach(el=>el.onclick=()=>{
      const key=el.dataset.key;
      if (state.folded.has(key)) state.folded.delete(key); else state.folded.add(key);
      render();
    });
    shadow.querySelectorAll('.select-pref').forEach(el=>el.onchange=()=>{
      updatePrefs(p=>{p.selection[el.dataset.key]=el.checked;});
      selectMissing(state.items,state.matched);
      render();
    });
    shadow.querySelectorAll('.retry').forEach(el=>el.onclick=()=>runIngest(state.items[el.dataset.idx].id));
    shadow.querySelectorAll('.link-repair').forEach(el=>el.onclick=()=>{
      const it=state.items[el.dataset.idx];
      const raw=window.prompt('粘贴此文件的可访问链接');
      if (!raw || !/^https?:\/\/[^\s]+$/i.test(raw.trim())) return;
      it.url=normalizeWileyPdf(raw.trim());it.fallbackUrls=[];it.localBytes=null;it.choice=it.checked=true;
      it.error='替代链接已就绪'; render();
    });
    shadow.querySelectorAll('.local-repair').forEach(el=>el.onclick=()=>{
      const it=state.items[el.dataset.idx];
      const input=document.createElement('input');input.type='file';
      input.onchange=async()=>{
        const f=input.files?.[0];
        if (!f||state.busy||!state.items.includes(it)) return;
        if (!f.size || f.size>MAX_RAW_BYTES) {it.error='请选择非空且不超过 144 MiB 的文件';render();return;}
        const data=await f.arrayBuffer();
        if (state.busy||!state.items.includes(it)) return;
        it.localBytes=new Uint8Array(data);it.fileName=f.name;it.label=f.name;it.choice=it.checked=true;
        it.error='替代文件已就绪';render();
      };
      input.click();
    });
    shadow.querySelectorAll('.wisp-chk').forEach(el => {
      el.onchange = e => {
        const idx = parseInt(e.target.dataset.idx, 10);
        if (state.items[idx]) state.items[idx].choice = state.items[idx].checked = e.target.checked;
        render();
      };
    });
    shadow.querySelectorAll('.wisp-note').forEach(el => {
      el.oninput = e => {
        const idx = parseInt(e.target.dataset.idx, 10);
        if (state.items[idx]) state.items[idx].note = e.target.value;
      };
    });
    const customIn = shadow.getElementById('wisp-custom-url');
    if (customIn) customIn.value = customDraft;
    const addAtt = shadow.getElementById('wisp-add-att');
    const addMain = shadow.getElementById('wisp-add-main');
    const pickFileBtn = shadow.getElementById('wisp-pick-file');
    const fileInput = shadow.getElementById('wisp-file-input');
    if (addAtt && customIn) addAtt.onclick = () => { if (addCustomUrl(customIn.value, 'supplement')) { customIn.value=''; render(); } };
    if (addMain && customIn) addMain.onclick = () => { if (addCustomUrl(customIn.value, 'fulltext')) { customIn.value=''; render(); } };
    if (pickFileBtn && fileInput) {
      pickFileBtn.onclick = () => fileInput.click();
      fileInput.onchange = async e => {
        if (await addLocalFiles(e.target.files)) render();
      };
    }
    const dropzone = shadow.getElementById('wisp-dropzone');
    if (dropzone) {
      dropzone.ondragover = e => { e.preventDefault(); };
      dropzone.ondrop = async e => {
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          if (await addLocalFiles(e.dataTransfer.files)) render();
          return;
        }
        const uri = e.dataTransfer && (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain'));
        if (uri && /^https?:\/\//i.test(uri.trim())) {
          e.preventDefault();
          if (addCustomUrl(uri.trim(), 'supplement')) render();
        }
      };
    }
    const sendBtn = shadow.getElementById('wisp-send');
    if (sendBtn) sendBtn.onclick = () => runIngest();
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, '&#39;');
  }

  function barePageUrl(href) {
    return String(href || '').split('#')[0];
  }

  window.addEventListener('resize', () => {
    if (hostEl) applyWrapPosition();
  });
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && state.open && !state.hiddenForPage) {
      if (state.closeMenuOpen) {
        state.closeMenuOpen = false;
      } else {
        state.open = false;
      }
      render();
    }
  });

  syncMenuCommands();

  let lastBareHref = barePageUrl(location.href);
  if (isScholarlyPage() && shouldAutoMount()) {
    setTimeout(() => mountUi(false), 600);
  }
  setInterval(() => {
    const curBare = barePageUrl(location.href);
    if (curBare !== lastBareHref) {
      lastBareHref = curBare;
      ++state.revision;
      if (state.busy) stopDownload(true);
      syncMenuCommands();
      if (isScholarlyPage() && shouldAutoMount()) {
        state.open = false;
        state.closeMenuOpen = false;
        setTimeout(() => mountUi(false), 800);
      } else if (hostEl) {
        hostEl.remove();
        hostEl = null;
      }
    }
  }, 1500);
})();
