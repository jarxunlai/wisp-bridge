// ==UserScript==
// @name         Wisp Study 内网全文与附件助手
// @namespace    https://github.com/jarxunlai/wisp-bridge
// @homepageURL  https://github.com/jarxunlai/wisp-bridge
// @version      0.4.3
// @description  在期刊与微信公众号页面复用浏览器会话，一键将正文（PDF / 结构化 Markdown）、补充材料（Supplement / 副表）、推文配图与同行评议（Peer Review）送入本地 Wisp Study 文献库
// @author       Wisp Study Local Bridge
// @match        *://*/*
// @updateURL    http://127.0.0.1:19421/wisp-study-bridge.user.js
// @downloadURL  http://127.0.0.1:19421/wisp-study-bridge.user.js
// @grant        GM_xmlhttpRequest
// @grant        GM_cookie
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

  const RECENT_CTX_KEY = 'wisp_recent_paper_v1';
  const GENERIC_STEM_WORDS = new Set(['article', 'articles', 'content', 'download', 'pdf', 'main', 'fulltext', 'full', 'supplement', 'supplementary', 'silverchair', 'watermark', 'sciencedirectassets', 'backfile']);

  function saveRecentPaperCtx(meta, pdfUrls, selectedLibrary) {
    if (!meta || document.contentType === 'application/pdf') return;
    if (!meta.doi && (!meta.title || meta.title.length < 12)) return;
    try {
      const payload = {
        ts: Date.now(),
        meta,
        pdfUrls: (pdfUrls || []).slice(0, 6),
        selectedLibrary: selectedLibrary || ''
      };
      if (typeof GM_setValue === 'function') GM_setValue(RECENT_CTX_KEY, JSON.stringify(payload));
    } catch {}
  }

  function tryInheritRecentPaperCtx(rawTitle) {
    try {
      if (typeof GM_getValue !== 'function') return null;
      const raw = GM_getValue(RECENT_CTX_KEY, '');
      if (!raw) return null;
      const saved = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!saved || !saved.meta || Date.now() - (saved.ts || 0) > 20 * 60 * 1000) return null;
      const hay = `${saved.meta.doi || ''} ${saved.meta.pmid || ''} ${saved.meta.url || ''} ${(saved.pdfUrls || []).join(' ')}`.toLowerCase();
      const tokens = `${location.pathname} ${rawTitle || ''}`
        .split(/[^a-z0-9]+/i)
        .map(s => s.trim().toLowerCase())
        .filter(s => s.length >= 5 && !GENERIC_STEM_WORDS.has(s) && !/^\d{1,4}$/.test(s));
      if (tokens.some(tok => hay.includes(tok))) {
        return saved;
      }
    } catch {}
    return null;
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
    let doi = extractDoiFromText(metaContent(['citation_doi', 'prism.doi', 'bepress_citation_doi', 'dc.identifier.doi', 'dc.identifier']))
      || extractDoiFromText(location.href);
    if (!doi) {
      const doiLink = document.querySelector('a[href*="doi.org/10."]');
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
    if (!title && document.contentType === 'application/pdf') {
      title = decodeURIComponent(location.pathname.split('/').pop() || 'PDF Document').replace(/\.pdf$/i, '');
    }

    if (document.contentType === 'application/pdf' && !doi) {
      const inherited = tryInheritRecentPaperCtx(title);
      if (inherited && inherited.meta) {
        return { ...inherited.meta };
      }
    }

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

    return { title, authors, journal, year, doi, pmid, url: location.href, abstractText, publisherUrl };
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
        if (!SECTION_HEADING_RE.test(candidate)) heading = candidate;
      }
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
      u.hash = '';
      const volatileRe = /^(expires|signature|key-pair-id|policy|token|x-amz-[a-z0-9_-]+|awsaccesskeyid|md5|pid|download|utm_[a-z0-9_]+)$/i;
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

  function scanCandidates() {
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
    if (mainPdfUrls.length) {
      for (const u of mainPdfUrls) {
        seen.add(u.split('#')[0]);
        seen.add(dedupeUrlKey(u));
      }
      const primaryMain = mainPdfUrls[0];
      items.push({
        id: 'main-pdf',
        url: primaryMain,
        fallbackUrls: mainPdfUrls.slice(1),
        fileName: guessFileName(primaryMain, '正文 PDF'),
        label: '正文 PDF',
        kind: 'fulltext',
        roleHint: 'fulltext',
        note: '',
        checked: true,
        _domOrder: domSeq++
      });
    }

    const fileExtRe = /\.(pdf|xlsx|xlsm|csv|tsv|docx|pptx|zip|gz|txt|md)(\?|$)/i;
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

    let autoCheckedSupps = 0;
    for (const it of items) {
      if (it.kind === 'fulltext') {
        it.checked = true;
      } else if (it._isImage || it._isArchive) {
        it.checked = false;
      } else if (autoCheckedSupps < 12) {
        it.checked = true;
        autoCheckedSupps++;
      } else {
        it.checked = false;
      }
    }

    return items;
  }

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      const timeoutMs = opts.timeout || 120000;
      let settled = false;
      let handle = null;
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
      if (typeof opts.fetch === 'boolean') details.fetch = opts.fetch;
      if (opts.cookie) details.cookie = opts.cookie;
      if (opts.cookiePartition) details.cookiePartition = opts.cookiePartition;
      handle = GM_xmlhttpRequest(details);
    });
  }

  function gmCookieListOnce(query) {
    return new Promise(resolve => {
      const fn = (typeof GM_cookie === 'object' && GM_cookie && typeof GM_cookie.list === 'function')
        ? GM_cookie.list.bind(GM_cookie)
        : (typeof GM_cookie === 'function' ? GM_cookie : null);
      if (!fn) {
        resolve([]);
        return;
      }
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolve([]);
        }
      }, 1500);
      try {
        fn(query, (cookies, err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(!err && Array.isArray(cookies) ? cookies : []);
        });
      } catch {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve([]);
        }
      }
    });
  }

  async function collectGmCookies(targetUrl) {
    const merged = new Map();
    const absorb = list => {
      for (const c of list || []) {
        if (c && c.name && typeof c.value === 'string') merged.set(c.name, c.value);
      }
    };
    absorb(await gmCookieListOnce({ url: targetUrl }));
    absorb(await gmCookieListOnce({ url: targetUrl, partitionKey: {} }));
    absorb(await gmCookieListOnce({ url: targetUrl, partitionKey: { topLevelSite: location.origin } }));
    try {
      const u = new URL(targetUrl, location.href);
      if (location.hostname === u.hostname || location.hostname.endsWith(`.${u.hostname}`) || u.hostname.endsWith(`.${location.hostname}`)) {
        for (const part of (document.cookie || '').split(';')) {
          const eq = part.indexOf('=');
          if (eq > 0) {
            const k = part.slice(0, eq).trim();
            const v = part.slice(eq + 1).trim();
            if (k && !merged.has(k)) merged.set(k, v);
          }
        }
      }
    } catch {}
    return Array.from(merged.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async function bridgeGetStatus(meta, libraryId) {
    const q = new URLSearchParams();
    if (meta.doi) q.set('doi', meta.doi);
    if (meta.pmid) q.set('pmid', meta.pmid);
    if (meta.title) q.set('title', meta.title);
    if (libraryId) q.set('library', libraryId);
    const res = await gmRequest({
      method: 'GET',
      url: `${BRIDGE_BASE}/status?${q.toString()}`,
      headers: { 'X-Wisp-Bridge': BRIDGE_HEADER },
      timeout: 8000
    });
    let parsed = null;
    try { parsed = JSON.parse(res.responseText || '{}'); } catch {}
    if (res.status !== 200 || !parsed || !parsed.ok) {
      const err = new Error((parsed && parsed.error) || `HTTP ${res.status}`);
      if (parsed && parsed.bridgeOnline) err._bridgeOnline = true;
      throw err;
    }
    return parsed;
  }

  async function bridgePostIngest(payload) {
    const res = await gmRequest({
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
      throw new Error(parsed.error || `入库失败 (HTTP ${res.status})`);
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
      if (/just a moment|attention required|cloudflare|verify you are human|security check/i.test(`${title} ${headSample.slice(0, 600)}`)) {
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

  function previewHead(u8) {
    if (!u8 || !u8.length) return '';
    if (hasPdfMagic(u8)) return '%PDF-';
    if (u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04) return 'PK\\x03\\x04 (ZIP/XLSX/DOCX)';
    const txt = new TextDecoder('utf-8', { fatal: false }).decode(u8.subarray(0, Math.min(u8.length, 240))).replace(/\s+/g, ' ').trim();
    return txt.slice(0, 140);
  }

  function parseHeaderValue(rawHeaders, name) {
    if (!rawHeaders) return '';
    const re = new RegExp(`^${name}\\s*:\\s*(.+)$`, 'im');
    const m = String(rawHeaders).match(re);
    return m ? m[1].trim() : '';
  }

  function retryWaitMs(retryAfterHeader, attempt) {
    const secs = parseFloat(retryAfterHeader || '');
    if (!Number.isNaN(secs) && secs > 0 && secs <= 30) return Math.round(secs * 1000);
    return [2400, 4800, 8500][attempt] || 6000;
  }

  async function fetchRawBytes(url, onRetryNote) {
    const t0 = Date.now();
    let retries = 0;
    const maxRetries = 3;
    let windowFetchError = '';

    // 1. Same-origin window.fetch (carries exact tab Cloudflare clearance & session cookies).
    try {
      const target = new URL(url, location.href);
      if (target.origin === location.origin) {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          const r = await window.fetch(target.href, { credentials: 'include' });
          const ct = r.headers.get('content-type') || '';
          if (r.ok) {
            const buf = await r.arrayBuffer();
            const bytes = new Uint8Array(buf);
            return {
              bytes,
              finalUrl: r.url || target.href,
              via: 'window.fetch',
              httpStatus: r.status,
              contentType: ct,
              retries,
              elapsedMs: Date.now() - t0,
              windowFetchError: ''
            };
          }
          const maxSameOriginAttempts = r.status === 403 ? 2 : maxRetries;
          if (r.status === 403 || r.status === 429 || r.status === 502 || r.status === 503 || r.status === 504) {
            if (attempt < maxSameOriginAttempts) {
              retries++;
              const wait = retryWaitMs(r.headers.get('retry-after'), attempt);
              if (onRetryNote) onRetryNote(`HTTP ${r.status} 站点频控，在当前标签页等待 ${(wait / 1000).toFixed(1)}s 后重试 (${retries}/${maxSameOriginAttempts})…`);
              await sleep(wait);
              continue;
            }
          }
          if (r.status === 404 || r.status === 410) {
            const err = new Error(`HTTP ${r.status}`);
            err._trace = { via: 'window.fetch', httpStatus: r.status, contentType: ct, finalUrl: r.url || target.href, retries, elapsedMs: Date.now() - t0 };
            throw err;
          }
          windowFetchError = `HTTP ${r.status}`;
          break;
        }
      }
    } catch (e) {
      if (e && e._trace) throw e;
      // Commonly TypeError: Failed to fetch when same-origin PDF endpoint 302-redirects to a cross-origin CDN without CORS.
      windowFetchError = (e && e.message) ? e.message : String(e);
    }

    // 2. Cross-origin capable GM_xmlhttpRequest with Referer, MV3 fetch transport escalation, and GM_cookie fallback.
    const acceptLang = (navigator.languages && navigator.languages.length ? navigator.languages.join(',') : navigator.language) || 'en-US,en;q=0.9';
    const gmModes = [
      { fetch: false, withCookies: false, label: 'GM_xmlhttpRequest', accept: 'application/pdf,application/octet-stream,*/*;q=0.9' },
      { fetch: true, withCookies: false, label: 'GM_xmlhttpRequest(fetch)', accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8' },
      { fetch: true, withCookies: true, label: 'GM_xmlhttpRequest(fetch+cookie)', accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8' }
    ];
    let modeIdx = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const mode = gmModes[Math.min(modeIdx, gmModes.length - 1)];
      let cookieStr = '';
      if (mode.withCookies) {
        cookieStr = await collectGmCookies(url);
      }
      const res = await gmRequest({
        method: 'GET',
        url,
        fetch: mode.fetch,
        cookie: cookieStr || undefined,
        headers: {
          Accept: mode.accept,
          'Accept-Language': acceptLang,
          Referer: location.href
        },
        responseType: 'arraybuffer'
      });
      const ct = parseHeaderValue(res.responseHeaders, 'content-type');
      if (res.status >= 200 && res.status < 300) {
        const bytes = new Uint8Array(res.response || new ArrayBuffer(0));
        return {
          bytes,
          finalUrl: res.finalUrl || url,
          via: mode.label,
          httpStatus: res.status,
          contentType: ct,
          retries,
          elapsedMs: Date.now() - t0,
          windowFetchError
        };
      }
      if (res.status === 403 && modeIdx + 1 < gmModes.length && attempt < maxRetries) {
        modeIdx++;
        retries++;
        const nextLabel = gmModes[modeIdx].label;
        if (onRetryNote) onRetryNote(`HTTP 403，切换通道 ${nextLabel} 重试 (${retries}/${maxRetries})…`);
        await sleep(900);
        continue;
      }
      if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxRetries) {
        retries++;
        const wait = retryWaitMs(parseHeaderValue(res.responseHeaders, 'retry-after'), attempt);
        if (onRetryNote) onRetryNote(`HTTP ${res.status} 限流/繁忙，等待 ${(wait / 1000).toFixed(1)}s 后自动重试 (${retries}/${maxRetries})…`);
        await sleep(wait);
        continue;
      }
      const errBytes = res.response ? new Uint8Array(res.response) : new Uint8Array(0);
      const err = new Error(`HTTP ${res.status}`);
      err._trace = {
        via: mode.label,
        windowFetchError,
        httpStatus: res.status,
        contentType: ct,
        finalUrl: res.finalUrl || url,
        sizeBytes: errBytes.length,
        headPreview: previewHead(errBytes),
        retries,
        elapsedMs: Date.now() - t0
      };
      throw err;
    }
    throw new Error('拉取重试次数耗尽');
  }

  async function fetchSmartBytes(url, expectPdf, onRetryNote) {
    const first = await fetchRawBytes(url, onRetryNote);
    let { bytes, finalUrl, via, httpStatus, contentType, retries, elapsedMs, windowFetchError } = first;
    const wantPdf = !!(expectPdf || /\.pdf(\?|#|$)/i.test(url));
    // Unwrap intermediate HTML PDF viewer wrappers (e.g. ScienceDirect / Gastroenterology / Wiley / Silverchair).
    if (wantPdf && !hasPdfMagic(bytes) && looksLikeHtml(bytes)) {
      const html = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      const inner = extractEmbeddedPdfUrl(html, finalUrl);
      if (inner && inner !== url) {
        const second = await fetchRawBytes(inner, onRetryNote);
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
        headPreview: previewHead(bytes),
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
        headPreview: previewHead(bytes),
        retries,
        elapsedMs
      }
    };
  }

  async function fetchItemWithFallbacks(it, onRetryNote, interstitialHosts) {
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
        httpStatus: 200,
        contentType: 'text/html',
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
        const res = await fetchSmartBytes(targetUrl, it.kind === 'fulltext', onRetryNote);
        if (uIdx > 0 || skippedHost) {
          res.trace.via = `${res.trace.via} (fallback)`;
        }
        return res;
      } catch (err) {
        lastErr = err;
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
    const fallback = { globalAutoHide: false, disabledHosts: [] };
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
    startingBridge: false,
    busy: false,
    statusText: '',
    statusTone: 'muted',
    guideMode: '',
    libraries: [],
    selectedLibrary: '',
    matched: null,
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
      const effRight = Math.max(10, Math.min(Math.max(10, vw - 330), pos.right));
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

  function roleBadge(item) {
    if (item.roleHint === 'wechat_article') return { text: '微信推文', bg: '#dcfce7', fg: '#15803d' };
    if (item.roleHint === 'wechat_figure') return { text: '推文配图', bg: '#f3e8ff', fg: '#6b21a8' };
    if (item.kind === 'fulltext' && /\.md$/i.test(item.fileName || '')) return { text: '正文 MD', bg: '#e6f2ec', fg: '#1d6b46' };
    if (item.kind === 'fulltext') return { text: '正文 PDF', bg: '#e6f2ec', fg: '#1d6b46' };
    if (item.roleHint === 'peer_review') return { text: '同行评议', bg: '#fef3c7', fg: '#92400e' };
    if (item.roleHint === 'table') return { text: '补充表格', bg: '#e0ecff', fg: '#1e40af' };
    if (item.roleHint === 'figure') return { text: '补充图片', bg: '#f3e8ff', fg: '#6b21a8' };
    return { text: '补充材料', bg: '#f1f0ec', fg: '#57534e' };
  }

  function truncateLabel(s, maxLen) {
    const clean = String(s || '').trim();
    return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen)}…`;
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
    state.meta = collectMetadata();
    state.items = scanCandidates();
    saveRecentPaperCtx(state.meta, state.items.filter(x => x.kind === 'fulltext').map(x => x.url), state.selectedLibrary);
    if (forceOpen) state.open = true;
    render();
    refreshStatus();
  }

  async function refreshStatus(libOverride) {
    try {
      const s = await bridgeGetStatus(state.meta, libOverride || state.selectedLibrary);
      state.online = true;
      state.bridgeAlive = true;
      state.libraries = s.libraries || [];
      state.selectedLibrary = libOverride || state.selectedLibrary || s.defaultLibrary || '';
      state.matched = s.matched;
      saveRecentPaperCtx(state.meta, state.items.filter(x => x.kind === 'fulltext').map(x => x.url), state.selectedLibrary);
      const heldFiles = (state.matched && state.matched.files) || [];
      const heldNames = new Set(heldFiles.map(f => String(f.title || '').toLowerCase()));
      const heldSuppKeys = new Set(heldFiles.map(f => canonicalSuppKey(f.title || '', f.note || '')).filter(Boolean));
      state.items.forEach(it => {
        if (it.kind === 'fulltext') {
          it.alreadyStored = !!(state.matched && state.matched.hasMainPdf);
        } else {
          const sk = canonicalSuppKey(it.url, it.label);
          const fn = String(it.fileName || '').toLowerCase();
          it.alreadyStored = (fn && heldNames.has(fn)) || (sk && heldSuppKeys.has(sk));
        }
        if (it.alreadyStored) it.checked = false;
      });
      state.statusText = '';
      state.guideMode = '';
    } catch (err) {
      state.online = false;
      state.guideMode = '';
      if (err && err._bridgeOnline) {
        state.bridgeAlive = true;
        state.statusTone = 'err';
        state.statusText = err.message;
      } else {
        state.bridgeAlive = false;
        state.statusTone = 'warn';
        const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
        state.statusText = isMac
          ? '本地 wisp_bridge 未启动（点下方「启动本地服务」按需拉起，无需手动刷新）'
          : '本地 wisp_bridge 未启动（双击 start-background.vbs 启动后再点重新检测）';
      }
    }
    render();
  }

  async function startLocalBridge() {
    if (state.startingBridge) return;
    state.startingBridge = true;
    state.statusTone = 'muted';
    state.statusText = '正在拉起本地 wisp_bridge 服务…';
    render();
    try {
      const a = document.createElement('a');
      a.href = 'wisp-bridge://start';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {}
    for (let i = 0; i < 10; i++) {
      await sleep(800);
      try {
        await bridgeGetStatus(state.meta, state.selectedLibrary);
        state.startingBridge = false;
        await refreshStatus(state.selectedLibrary);
        return;
      } catch (err) {
        if (err && err._bridgeOnline) {
          state.startingBridge = false;
          await refreshStatus(state.selectedLibrary);
          return;
        }
      }
    }
    state.startingBridge = false;
    state.statusTone = 'warn';
    const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
    state.statusText = isMac
      ? '尚未检测到本地服务，请先在仓库目录运行一次 ./install-launcher-macos.sh 注册唤起协议，再点启动。'
      : '尚未检测到本地服务，请确认已手动启动 wisp_bridge 后点击「重新检测」。';
    render();
  }

  async function runIngest() {
    if (state.busy) return;
    if (state.matched && state.matched.inTrash) {
      state.statusTone = 'err';
      state.guideMode = '';
      state.statusText = '该篇文献当前在 Wisp Study 回收站中，请先在客户端回收站恢复后再挂入文件。';
      render();
      return;
    }
    const chosen = state.items.filter(x => x.checked);
    if (chosen.length === 0 && state.matched) {
      state.statusTone = 'warn';
      state.guideMode = '';
      state.statusText = '文献条目已在库中；请至少勾选一个要追加的附件，或在下方粘贴链接 / 拖入本地文件。';
      render();
      return;
    }
    state.busy = true;
    state.statusTone = 'muted';
    state.guideMode = '';
    const MAX_BATCH_RAW_BYTES = 12 * 1024 * 1024;
    let batchFiles = [];
    let batchTraces = [];
    let batchRawBytes = 0;
    let batchCount = 0;
    let activePaperId = state.matched ? state.matched.id : '';
    let anyPaperAdded = false;
    let lastLibraryName = '';
    let lastInInbox = false;
    const allSaved = [];
    const allSkipped = [];
    const allBackendFails = [];
    const localErrors = [];
    const interstitialHosts = new Set();
    let interstitialBlockedCount = 0;
    let interstitialHostSample = '';
    let hitCloudflareBlock = false;

    const flushBatch = async (isFinal) => {
      batchCount++;
      state.statusText = (batchCount === 1 && isFinal)
        ? '正在写入本地 Wisp Study 文献库…'
        : `正在写入本地 Wisp Study 文献库（第 ${batchCount} 批，${batchFiles.length} 个文件）…`;
      render();
      const res = await bridgePostIngest({
        libraryId: state.selectedLibrary,
        paperId: activePaperId,
        lookupMetadata: batchCount === 1 && !(state.meta && state.meta.isWechat),
        paper: state.meta,
        files: batchFiles,
        clientTraces: batchTraces
      });
      if (res.paperId) activePaperId = res.paperId;
      if (res.paperAdded) anyPaperAdded = true;
      if (res.libraryName) lastLibraryName = res.libraryName;
      lastInInbox = !!res.inInbox;
      allSaved.push(...(res.saved || []));
      allSkipped.push(...(res.skipped || []));
      allBackendFails.push(...(res.failed || []).map(f => `${f.fileName || f.url}：${f.reason}`));
      batchFiles = [];
      batchTraces = [];
      batchRawBytes = 0;
    };

    let prevBytesLen = 0;
    if (isWechatArticlePage()) {
      const freshBundle = collectWechatMetadataAndContent();
      cachedWechatBundle = freshBundle;
      state.meta = freshBundle.meta;
      const mdItem = chosen.find(x => x.id === 'wechat-md');
      if (mdItem) {
        mdItem.localBytes = new TextEncoder().encode(freshBundle.fullMarkdown);
      }
    }

    try {
      for (let i = 0; i < chosen.length; i++) {
        const it = chosen[i];
        if (it.localBytes && it.localBytes.length) {
          const bytes = it.localBytes;
          if (batchFiles.length > 0 && batchRawBytes + bytes.length > MAX_BATCH_RAW_BYTES) {
            await flushBatch(false);
          }
          const itemOrigin = it.url || location.href;
          const trace = {
            ok: true,
            label: it.label,
            requestedUrl: itemOrigin,
            finalUrl: itemOrigin,
            via: it.viaHint || 'local-file',
            httpStatus: 200,
            contentType: it.contentTypeHint || 'application/octet-stream',
            sizeBytes: bytes.length,
            headPreview: previewHead(bytes),
            retries: 0,
            elapsedMs: 0
          };
          batchTraces.push(trace);
          batchFiles.push({
            url: itemOrigin,
            fileName: it.fileName || 'attachment',
            kind: it.kind,
            roleHint: it.roleHint,
            linkText: it.note ? '' : (it.label || it.fileName),
            note: it.note || '',
            dataBase64: bytesToBase64(bytes),
            trace
          });
          batchRawBytes += bytes.length;
          if (batchRawBytes >= MAX_BATCH_RAW_BYTES && i < chosen.length - 1) {
            await flushBatch(false);
          }
          continue;
        }

        if (i > 0 && prevBytesLen > 0) await sleep(prevBytesLen > 5 * 1024 * 1024 ? 1500 : 900);
        state.statusText = `正在拉取 (${i + 1}/${chosen.length})：${it.label}…`;
        render();
        try {
          const { bytes, finalUrl, trace } = await fetchItemWithFallbacks(
            it,
            note => {
              state.statusText = `(${i + 1}/${chosen.length}) ${it.label}：${note}`;
              render();
            },
            interstitialHosts
          );
          prevBytesLen = bytes.length;
          trace.label = it.label;
          if (batchFiles.length > 0 && batchRawBytes + bytes.length > MAX_BATCH_RAW_BYTES) {
            await flushBatch(false);
          }
          batchTraces.push(trace);
          batchFiles.push({
            url: finalUrl || it.url,
            fileName: guessFileName(finalUrl || it.url, it.fileName || it.label),
            kind: it.kind,
            roleHint: it.roleHint,
            linkText: it.label,
            note: it.note || '',
            dataBase64: bytesToBase64(bytes),
            trace
          });
          batchRawBytes += bytes.length;
          if (batchRawBytes >= MAX_BATCH_RAW_BYTES && i < chosen.length - 1) {
            await flushBatch(false);
          }
        } catch (err) {
          prevBytesLen = 0;
          const extra = (err && err._trace) || {};
          if ((err && err._kind === 'challenge_html') || (extra.httpStatus === 403 && /just a moment|cloudflare|challenge/i.test(extra.headPreview || ''))) {
            hitCloudflareBlock = true;
          }
          batchTraces.push({
            ok: false,
            label: it.label,
            requestedUrl: extra.requestedUrl || it.url,
            finalUrl: extra.finalUrl || '',
            via: extra.via || 'unknown',
            windowFetchError: extra.windowFetchError || undefined,
            httpStatus: extra.httpStatus || 0,
            contentType: extra.contentType || '',
            sizeBytes: extra.sizeBytes || 0,
            headPreview: extra.headPreview || '',
            retries: extra.retries || 0,
            elapsedMs: extra.elapsedMs || 0,
            error: err.message || String(err)
          });
          if (err && err._kind === 'download_interstitial') {
            interstitialBlockedCount++;
            if (!interstitialHostSample) {
              try { interstitialHostSample = err._host || new URL(it.url, location.href).hostname; } catch {}
            }
          } else {
            localErrors.push(`${it.label}：${err.message || String(err)}`);
          }
        }
      }

      const cfTip = hitCloudflareBlock
        ? '；若站点 Cloudflare 拦截后台拉取，可点页面 PDF 打开后复制地址栏链接点「+正文」，或直接将已下载文件拖入本面板 / 点「📂」'
        : '';

      const canUpsertPaper = !!(
        state.matched
        || (state.meta && (state.meta.doi || state.meta.pmid || (state.meta.title && state.meta.title.trim())))
      );

      if (batchCount === 0 && batchFiles.length === 0 && chosen.length > 0 && !canUpsertPaper) {
        const failReasons = [];
        if (interstitialBlockedCount > 0) {
          failReasons.push(`${interstitialBlockedCount} 个文件因 ${interstitialHostSample || '站点'} 返回「Preparing to download」下载准备页未能拉取`);
        }
        failReasons.push(...localErrors);
        await bridgePostLog({
          event: 'ingest_all_fetch_failed',
          pageUrl: location.href,
          paperTitle: state.meta ? state.meta.title : '',
          doi: state.meta ? state.meta.doi : '',
          summary: failReasons.join('；'),
          clientTraces: batchTraces
        });
        state.busy = false;
        state.statusTone = 'err';
        state.guideMode = interstitialBlockedCount > 0 ? 'interstitial' : '';
        state.statusText = `文献条目：未新建（未识别页面元数据） · 附件：保存 0 个，未保存 ${chosen.length} 个（${failReasons.join('；')}）${cfTip}`;
        render();
        return;
      }

      if (batchCount === 0 || batchFiles.length > 0 || batchTraces.length > 0) {
        await flushBatch(true);
      }

      const savedN = allSaved.length;
      const skipN = allSkipped.length;
      const totalFailCount = interstitialBlockedCount + localErrors.length + allBackendFails.length;
      const entryAction = anyPaperAdded ? '已新建入库' : '已在库中';
      const inboxNote = lastInInbox ? '（保留在「筛选」队列）' : '';

      state.busy = false;
      await refreshStatus(state.selectedLibrary);

      if (chosen.length === 0) {
        state.statusTone = 'ok';
        state.guideMode = '';
        state.statusText = `文献条目：${entryAction}「${lastLibraryName}」${inboxNote} · 附件：本页未勾选文件。`;
      } else if (totalFailCount === 0) {
        state.statusTone = 'ok';
        state.guideMode = '';
        state.statusText = `文献条目：${entryAction}「${lastLibraryName}」${inboxNote} · 附件：新增 ${savedN} 个${skipN ? `，已存在跳过 ${skipN} 个` : ''}${batchCount > 1 ? `（分 ${batchCount} 批写入）` : ''}。切回 Wisp Study 窗口即自动刷新显示。`;
      } else {
        const failParts = [];
        if (interstitialBlockedCount > 0) {
          failParts.push(`${interstitialBlockedCount} 个文件因 ${interstitialHostSample || '站点'} 返回「Preparing to download」下载准备页未能直接拉取`);
        }
        failParts.push(...localErrors, ...allBackendFails);
        state.statusTone = 'warn';
        state.guideMode = interstitialBlockedCount > 0 ? 'interstitial' : '';
        state.statusText = `文献条目：${entryAction}「${lastLibraryName}」${inboxNote} · 附件：保存 ${savedN} 个${skipN ? `，跳过 ${skipN} 个` : ''}，未保存 ${totalFailCount} 个（${failParts.join('；')}）${cfTip}`;
      }
    } catch (err) {
      state.busy = false;
      state.statusTone = 'err';
      state.guideMode = '';
      state.statusText = allSaved.length > 0
        ? `已写入 ${allSaved.length} 个文件，但后续批次出错：${err.message}`
        : err.message;
    }
    render();
  }

  function addCustomUrl(rawText, asKind) {
    const urls = (rawText || '').split(/\s+/).map(s => s.trim()).filter(s => /^https?:\/\//i.test(s));
    if (!urls.length) return false;
    if (asKind === 'fulltext') {
      state.items.forEach(x => {
        if (x.kind === 'fulltext') x.checked = false;
      });
    }
    for (const u of urls) {
      const role = asKind === 'fulltext' ? 'fulltext' : classifyLink(u, '', '');
      state.items.push({
        id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        url: normalizeWileyPdf(u),
        fallbackUrls: [],
        fileName: guessFileName(u, ''),
        label: guessFileName(u, u),
        kind: asKind === 'fulltext' ? 'fulltext' : 'supplement',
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

    for (const f of files) {
      const buf = await f.arrayBuffer();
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
            x.checked = false;
          }
        });
      }
      state.items.push({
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
    let tipSummary = `识别到 ${totalCount} 个可抓文件`;
    if (state.online && state.matched) {
      const heldTag = state.matched.hasMainPdf
        ? (meta.isWechat ? '已在库(已有全文)' : '已在库(已有PDF)')
        : (meta.isWechat ? '已在库(缺全文)' : '已在库(缺PDF)');
      tipSummary = `${heldTag} · ${tipSummary}`;
    } else if (!state.online) {
      tipSummary = '未连接本地 wisp_bridge';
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
        .card { width: 320px; max-height: min(520px, 74vh); display: flex; flex-direction: column; background: #faf9f6; border: 1px solid #d6d3cd; border-radius: 11px; box-shadow: 0 10px 30px rgba(0,0,0,0.16); overflow: hidden; }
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
        .list { display: flex; flex-direction: column; gap: 5px; max-height: 175px; overflow-y: auto; padding-right: 2px; }
        .item { display: flex; flex-direction: column; gap: 3px; padding: 5px 7px; border: 1px solid #e7e5e0; border-radius: 7px; background: #fff; }
        .item-top { display: flex; align-items: center; gap: 6px; cursor: pointer; }
        .item-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
        .badge { flex: none; padding: 1px 5px; border-radius: 4px; font-size: 10.5px; font-weight: 500; }
        .note-in { font-size: 11px !important; padding: 2px 5px !important; color: #57534e !important; }
        .add-box { display: flex; gap: 4px; padding-top: 4px; border-top: 1px dashed #d6d3cd; }
        .btn { padding: 4px 8px; border-radius: 6px; border: 1px solid #d6d3cd; background: #fff; color: #1c1917; font-size: 11.5px; cursor: pointer; font-weight: 500; flex: none; }
        .btn:hover { background: #f1efe9; }
        .btn-primary { background: #1d6b46; border-color: #1d6b46; color: #fff; width: 100%; padding: 7px 12px; font-size: 12.5px; }
        .offline-bar { display: flex; gap: 6px; }
        .btn-start { flex: 1; border-color: #1d6b46; color: #1d6b46; font-weight: 600; }
        .btn-start:hover { background: #eef6f1; }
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
                <select id="wisp-lib" ${!state.libraries.length ? 'disabled' : ''}>
                  ${state.libraries.length
                    ? state.libraries.map(l => `<option value="${escapeAttr(l.id)}" ${l.id === state.selectedLibrary ? 'selected' : ''}>${escapeHtml(l.name)} (${l.papers}篇)${l.active ? ' · 当前' : ''}</option>`).join('')
                    : `<option value="">${state.bridgeAlive ? '等待连接 Wisp Study (wisp)' : '未连接到 wisp_bridge'}</option>`}
                </select>
              </div>
              <div class="meta-box">
                <div class="meta-title">${escapeHtml(meta.title || '（未识别标题）')}</div>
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
                    : '<span>库中尚无，将新建</span>'}
                </div>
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
              <div class="fold-bar" id="wisp-fold-list">
                <span>${state.listFolded ? '▸' : '▾'} 候选文件（已选 ${checkedCount} / 共 ${totalCount}）</span>
                <span style="font-size:11px;color:#78716c;">${state.listFolded ? '展开' : '折叠列表'}</span>
              </div>
              ${!state.listFolded ? `
                <div class="list">
                  ${state.items.length === 0 ? `<div style="color:#78716c;font-size:11.5px;padding:3px 2px;">${meta.publisherUrl ? '当前页未直接露出文件直链，可点上方「↗ 出版社正文页」前往期刊页导入，或将链接粘贴 / 文件拖入下方：' : '未直接露出下载链接，可将 PDF / 补充表 / 审稿意见链接粘贴或拖入下方：'}</div>` : ''}
                  ${state.items.map((it, idx) => {
                    const b = roleBadge(it);
                    return `
                      <div class="item">
                        <label class="item-top">
                          <input type="checkbox" data-idx="${idx}" class="wisp-chk" ${it.checked ? 'checked' : ''} />
                          <span class="badge" style="background:${b.bg};color:${b.fg};">${b.text}</span>
                          <span class="item-label" title="${escapeAttr(it.label + '\n' + it.url)}">${escapeHtml(it.label)}</span>
                          ${it.alreadyStored ? `<span style="flex:none;font-size:10.5px;color:#1d6b46;font-weight:600;">✓已存</span>` : ''}
                        </label>
                        ${it.kind === 'supplement' && it.checked ? `<input type="text" class="note-in wisp-note" data-idx="${idx}" value="${escapeAttr(it.note)}" placeholder="备注（留空自动标为「${b.text} · 来源」）" />` : ''}
                      </div>
                    `;
                  }).join('')}
                </div>
              ` : ''}
              <div class="add-box">
                <input type="text" id="wisp-custom-url" placeholder="粘贴链接，或将已下载文件拖入面板…" />
                <button class="btn" id="wisp-add-att" title="作为补充材料/同行评议加入">+附件</button>
                <button class="btn" id="wisp-add-main" title="作为正文 PDF 加入">+正文</button>
                <button class="btn" id="wisp-pick-file" title="选择本机已下载的 PDF / 补充表直接入库">📂</button>
                <input type="file" id="wisp-file-input" multiple accept=".pdf,.xlsx,.xlsm,.csv,.tsv,.docx,.pptx,.zip,.gz,.txt,.md,.png,.jpg,.jpeg,.gif,.tif,.tiff,.webp" style="display:none;" />
              </div>
              ${state.statusText ? `<div class="status">${escapeHtml(state.statusText)}</div>` : ''}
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
              ${!state.bridgeAlive ? `
                <div class="offline-bar">
                  <button type="button" class="btn btn-start" id="wisp-start-bridge" ${state.startingBridge ? 'disabled' : ''}>
                    ${state.startingBridge ? '正在启动服务…' : '▶ 启动本地服务'}
                  </button>
                  <button type="button" class="btn" id="wisp-retry-bridge" ${state.startingBridge ? 'disabled' : ''}>重新检测</button>
                </div>
              ` : ''}
              <button class="btn btn-primary" id="wisp-send" ${state.busy || !state.online ? 'disabled' : ''}>
                ${state.busy ? '正在拉取并写入…' : `一键送入 Wisp Study (${checkedCount})`}
              </button>
            </div>
          </div>
        `}
      </div>
    `;

    applyWrapPosition();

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

    const logsBtn = shadow.getElementById('wisp-logs');
    if (logsBtn) logsBtn.onclick = async () => {
      await bridgePostLog({
        event: 'page_snapshot',
        pageUrl: location.href,
        paperTitle: state.meta ? state.meta.title : '',
        doi: state.meta ? state.meta.doi : '',
        summary: `手动诊断快照：识别到 ${state.items.length} 个候选链接`,
        candidates: state.items.map(it => ({ label: it.label, url: it.url, kind: it.kind, roleHint: it.roleHint, checked: it.checked }))
      });
      window.open(`${BRIDGE_BASE}/logs`, '_blank', 'noopener');
    };

    const rescanBtn = shadow.getElementById('wisp-rescan');
    if (rescanBtn) rescanBtn.onclick = () => {
      state.meta = collectMetadata();
      state.items = scanCandidates();
      refreshStatus(state.selectedLibrary);
    };
    const libSel = shadow.getElementById('wisp-lib');
    if (libSel) libSel.onchange = e => {
      state.selectedLibrary = e.target.value;
      refreshStatus(state.selectedLibrary);
    };
    shadow.querySelectorAll('.wisp-chk').forEach(el => {
      el.onchange = e => {
        const idx = parseInt(e.target.dataset.idx, 10);
        if (state.items[idx]) state.items[idx].checked = e.target.checked;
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
    const addAtt = shadow.getElementById('wisp-add-att');
    const addMain = shadow.getElementById('wisp-add-main');
    const pickFileBtn = shadow.getElementById('wisp-pick-file');
    const fileInput = shadow.getElementById('wisp-file-input');
    if (addAtt && customIn) addAtt.onclick = () => { if (addCustomUrl(customIn.value, 'supplement')) render(); };
    if (addMain && customIn) addMain.onclick = () => { if (addCustomUrl(customIn.value, 'fulltext')) render(); };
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
    const startBridgeBtn = shadow.getElementById('wisp-start-bridge');
    if (startBridgeBtn) startBridgeBtn.onclick = startLocalBridge;
    const retryBridgeBtn = shadow.getElementById('wisp-retry-bridge');
    if (retryBridgeBtn) retryBridgeBtn.onclick = () => refreshStatus(state.selectedLibrary);
    const sendBtn = shadow.getElementById('wisp-send');
    if (sendBtn) sendBtn.onclick = runIngest;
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
