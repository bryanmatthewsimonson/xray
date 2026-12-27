import { CONFIG } from './config.js';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import {
  isComplexTable, sanitizeIslandNode, sanitizeIslandString,
  wrapIsland, islandPattern
} from './content-islands.js';
import { normalize } from './metadata/url-normalizer.js';
import { stripOverlayNodes } from './overlay-strip.js';

// Scheme + quote guard for markdownToHtml's emitted src/href values.
// Returns the attribute-safe value, or '' when the target is rejected.
// The scheme sniff runs over a control/whitespace-stripped copy so
// "java\nscript:" can't dodge it; data: stays allowed for images only
// (data:image/...), never as executable text.
function sanitizeMdUrl(raw) {
  const value = String(raw || '').trim();
  const compact = value.replace(/[\s\u0000-\u001f]+/g, '').toLowerCase();
  if (/^(javascript|vbscript):/.test(compact)) return '';
  if (/^data:/.test(compact) && !/^data:image\//.test(compact)) return '';
  return value.replace(/"/g, '&quot;');
}

// A tweet's displayed text with its line breaks: a <br> is a newline
// and source-formatting whitespace is one space. innerText would do
// this, but it needs layout, and the clone the pre-pass reads has none.
function tweetTextOf(node) {
  let out = '';
  for (const child of Array.from(node.childNodes || [])) {
    if (child.nodeType === 3) {
      out += String(child.nodeValue || '').replace(/[ \t\n\r\f]+/g, ' ');
    } else if (child.nodeType === 1) {
      const name = String(child.nodeName || '').toUpperCase();
      if (name === 'BR') out += '\n';
      else if (name !== 'SCRIPT' && name !== 'STYLE') out += tweetTextOf(child);
    }
  }
  return out;
}

// Text → paragraphs of lines: one newline breaks a line, a blank line
// breaks a paragraph; edge spaces and empty lines go.
function tweetParagraphs(text) {
  const paragraphs = [[]];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const current = paragraphs[paragraphs.length - 1];
    if (line) current.push(line);
    else if (current.length) paragraphs.push([]);
  }
  return paragraphs.filter(lines => lines.length);
}

// A tweet's own status URL, on twitter.com or x.com (www./mobile.
// allowed): /<handle>/status/<id>, /i/web/status/<id>, or /statuses/.
// Group 1 is the tweet id.
const TWEET_STATUS_RX = /^https?:\/\/(?:(?:www|mobile)\.)?(?:twitter|x)\.com\/(?:i\/web|[A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,20})(?:[/?#]|$)/i;

// The tweet id an embed carries as data-tweet-id, on itself or (a tweet
// widgets.js already rendered) on its iframe. '' = none.
function tweetIdOf(tweet) {
  for (const el of [tweet, tweet.querySelector('[data-tweet-id]')]) {
    const id = String((el && el.getAttribute && el.getAttribute('data-tweet-id')) || '').trim();
    if (/^\d{1,20}$/.test(id)) return id;
  }
  return '';
}

// The tweet's own status link: the LAST status link outside the tweet
// text `textEl` (the date link of the standard embed; a status link
// inside the text names some other tweet), else a status link to the
// embed's own data-tweet-id, else the blockquote's cite, else
// twitter.com/i/web/status/<data-tweet-id>. Never a profile, hashtag,
// t.co or look-alike-host link.
function tweetStatusUrl(tweet, textEl) {
  const inText = new Set(textEl ? Array.from(textEl.querySelectorAll('a[href]')) : []);
  const links = Array.from(tweet.querySelectorAll('a[href]'))
    .filter(a => TWEET_STATUS_RX.test(a.href || ''));
  const outside = links.filter(a => !inText.has(a));
  if (outside.length) return outside[outside.length - 1].href;
  const id = tweetIdOf(tweet);
  const own = id && links.find(a => TWEET_STATUS_RX.exec(a.href)[1] === id);
  if (own) return own.href;
  const cite = String((tweet.getAttribute && tweet.getAttribute('cite')) || '').trim();
  if (TWEET_STATUS_RX.test(cite)) return cite;
  return id ? `https://twitter.com/i/web/status/${id}` : '';
}

// The author as the standard embed prints it, "— Name (@handle) ": the
// bare text directly inside the blockquote, or of the <p> that holds
// the status link when that is not the tweet text (WordPress's wpautop
// wraps the line in one). Else the @handle in the status URL. Never a
// link's text.
function tweetAuthor(tweet, statusUrl, textEl) {
  const ownText = (el) => Array.from(el.childNodes || [])
    .filter(child => child.nodeType === 3).map(child => child.nodeValue || '').join('');
  const holders = [tweet, ...Array.from(tweet.childNodes || []).filter(child => statusUrl &&
    child.nodeType === 1 && child !== textEl && String(child.nodeName || '').toUpperCase() === 'P' &&
    Array.from(child.querySelectorAll('a[href]')).some(a => a.href === statusUrl))];
  for (const el of holders) {
    const printed = /^[\u2014\u2013-]\s*(\S[\s\S]*)$/.exec(ownText(el).replace(/[ \t\n\r\f]+/g, ' ').trim());
    if (printed) return printed[1].trim();
  }
  const handle = /^https?:\/\/[^/]+\/([A-Za-z0-9_]{1,15})\/status/i.exec(statusUrl || '');
  return handle && handle[1].toLowerCase() !== 'i' ? '@' + handle[1] : '';
}

// The tweet link's Markdown destination: an absolute http(s) URL only,
// with every character that can end or restructure a link destination
// percent-encoded, so "[View on Twitter/X](…)" cannot be broken out of,
// in X-Ray's markdownToHtml or a CommonMark renderer. '' = no link.
function tweetLinkUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch (e) { return ''; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  return url.href.replace(/[()[\]*`\\<>\s]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

// Text inside <xmp>, <iframe>, <noembed> and <noframes> serializes
// unescaped (HTML's raw-text rule). Text a script put in one that holds
// the element's own end tag, "</xmp><img src=x onerror=…>", therefore
// comes back as markup in every parse of the serialized article: the
// image fix-up, Turndown, the reader (JOURNAL 2026-09-30). Run on the
// clone before Readability serializes it. An <xmp>, whose text the page
// shows, becomes a <pre> holding the same text. The others, whose text
// the page never shows, lose it. Text that cannot end its element
// round-trips unchanged and is left alone.
function neutralizeRawText(doc) {
  doc.querySelectorAll('xmp, iframe, noembed, noframes').forEach(el => {
    const tag = String(el.nodeName || '').toLowerCase();
    const text = el.textContent || '';
    if (!new RegExp(`</${tag}[\\s/>]`, 'i').test(text)) return;
    if (tag === 'xmp') {
      const pre = doc.createElement('pre');
      pre.textContent = text;
      el.parentNode?.replaceChild(pre, el);
    } else {
      el.textContent = '';
    }
  });
}

// The clean stand-in extractArticle swaps in for an embedded tweet, on
// the page's CLONE (the live page is never written). Built with DOM
// calls only, never innerHTML: `text` and `author` are the tweet's
// DISPLAYED text (textContent undoes the page's escaping), so a tweet
// that reads "<img src=x onerror=…>" has to stay text. Parsed as HTML,
// it became live markup that ran on the captured site (JOURNAL
// 2026-09-30). One <p> per paragraph of `text`, a <br> per line break.
// The author rides twice, because Readability drops a <footer>: as
// `data-tweet-author` for the Markdown rule, and as a visible <cite>.
export function buildTweetEmbed(doc, { text = '', author = '', url = '' } = {}) {
  const quote = doc.createElement('blockquote');
  quote.className = 'xr-tweet-embed';
  quote.setAttribute('data-tweet-url', url);
  if (author) quote.setAttribute('data-tweet-author', author);
  const paragraphs = tweetParagraphs(text);
  (paragraphs.length ? paragraphs : [[]]).forEach(lines => {
    const p = doc.createElement('p');
    lines.forEach((line, i) => {
      if (i) p.appendChild(doc.createElement('br'));
      p.appendChild(doc.createTextNode(line));
    });
    quote.appendChild(p);
  });
  if (author) {
    const byline = doc.createElement('cite');
    byline.textContent = `— ${author}`;
    quote.appendChild(byline);
  }
  if (url) {
    // A line break keeps the byline and the link apart in the reader.
    if (author) quote.appendChild(doc.createElement('br'));
    const cite = doc.createElement('cite');
    const a = doc.createElement('a');
    a.setAttribute('href', url);
    a.textContent = url;
    cite.appendChild(a);
    quote.appendChild(cite);
  }
  return quote;
}

export const ContentExtractor = {
  // Extract article using Readability (bundled via npm)
  extractArticle: () => {
    try {
      // Clone FIRST: every pass below edits the clone, and the user's
      // tab is only ever read (JOURNAL 2026-09-30). The live <img> list
      // is taken in the same synchronous block as the clone, so no page
      // script runs in between and the two lists pair index-for-index;
      // Fix A reads its layout-only sizes from the live twin.
      const liveImgs = Array.from(document.querySelectorAll('img'));
      const documentClone = document.cloneNode(true);
      const cloneImgs = Array.from(documentClone.querySelectorAll('img'));
      const imgsPaired = liveImgs.length === cloneImgs.length;
      // Clone images a pass below gives a new source. Their live twin
      // still shows the old one (a 1x1 placeholder, an alt-text box, a
      // broken-image icon), so its layout says nothing about the new
      // image: Fix A sizes these from their attributes alone.
      const repointed = new Set();

      // Pre-process lazy-loaded images
      documentClone.querySelectorAll('img[data-src], img[data-lazy-src], img[data-original], img[data-lazy]').forEach(img => {
          const lazySrc = img.dataset.src || img.dataset.lazySrc || img.dataset.original || img.dataset.lazy;
          if (lazySrc && (!img.src || img.src.includes('data:') || img.src.includes('placeholder') || img.src.includes('blank'))) {
              img.src = lazySrc;
              repointed.add(img);
          }
      });

      // Handle srcset fallback for images without proper src
      documentClone.querySelectorAll('img[srcset]:not([src]), img[data-srcset]').forEach(img => {
          const srcset = img.srcset || img.dataset.srcset;
          if (srcset) {
              const firstUrl = srcset.split(',')[0].trim().split(/\s+/)[0];
              if (firstUrl && (!img.src || img.src.includes('data:') || img.src.includes('placeholder'))) {
                  img.src = firstUrl;
                  repointed.add(img);
              }
          }
      });

      // Handle noscript image fallbacks (many sites put real images in noscript tags).
      // Parsed in an element the CLONE owns: the clone has no browsing
      // context, so the markup loads nothing and runs no handler. An
      // element of the live page would do both, even detached.
      documentClone.querySelectorAll('noscript').forEach(noscript => {
          const temp = documentClone.createElement('div');
          temp.innerHTML = noscript.textContent || noscript.innerHTML;
          const noscriptImgs = temp.querySelectorAll('img[src]');
          noscriptImgs.forEach(nImg => {
              const parent = noscript.parentElement;
              if (parent) {
                  const existingImg = parent.querySelector('img');
                  if (existingImg && (!existingImg.src || existingImg.src.includes('data:') || existingImg.src.includes('placeholder'))) {
                      existingImg.src = nImg.src;
                      repointed.add(existingImg);
                      if (nImg.alt) existingImg.alt = nImg.alt;
                  }
              }
          });
      });

      // Fix A: Preserve original image dimensions
      // Small images (avatars, icons, emoji) get enlarged by max-width:100% in reader view.
      // The sizes need layout, which only the live page has: read them
      // from the live twin, stamp the clone. Unpaired lists (never seen;
      // a guard) and re-pointed images fall back to the width/height
      // attributes.
      cloneImgs.forEach((img, i) => {
          const live = imgsPaired && !repointed.has(img) ? liveImgs[i] : null;
          const naturalWidth = (live && live.naturalWidth) || parseInt(img.getAttribute('width')) || (live && live.offsetWidth) || 0;
          const naturalHeight = (live && live.naturalHeight) || parseInt(img.getAttribute('height')) || (live && live.offsetHeight) || 0;
          // Only tag small images (< 100px) to prevent enlargement in reader view
          if (naturalWidth > 0 && naturalWidth < 100) {
              img.classList.add('xr-inline-img');
              img.setAttribute('width', naturalWidth);
              img.setAttribute('height', naturalHeight || naturalWidth);
          }
      });

      // Pre-process embedded tweets (expanded selectors for NYT, etc.)
      documentClone.querySelectorAll([
          'blockquote.twitter-tweet',
          'blockquote[cite*="twitter.com"]',
          'blockquote[cite*="x.com"]',
          '[data-tweet-id]',
          '[data-component="tweet-embed"]',
          '.tweet-embed',
          '.twitter-tweet',
          'div[class*="tweet-embed"]',
          'div[class*="twitter-tweet"]'
      ].join(', ')).forEach(tweet => {
          // Extract tweet text (the first <p>, else the whole embed; <br>
          // kept as a line break), its own status URL, and the author.
          const textEl = tweet.querySelector('p');
          const tweetText = (textEl && tweetTextOf(textEl).trim()) || tweetTextOf(tweet);
          const tweetUrl = tweetStatusUrl(tweet, textEl);
          const authorName = tweetAuthor(tweet, tweetUrl, textEl);

          // Replace complex tweet HTML with clean blockquote
          const cleanTweet = buildTweetEmbed(documentClone, { text: tweetText, author: authorName, url: tweetUrl });

          tweet.parentNode?.replaceChild(cleanTweet, tweet);
      });

      // Also handle Twitter avatar/profile images - constrain their size
      documentClone.querySelectorAll('img[src*="pbs.twimg.com/profile_images"], img[src*="twimg.com/profile"]').forEach(img => {
          img.classList.add('xr-inline-img');
          img.style.width = '48px';
          img.style.height = '48px';
          img.style.borderRadius = '50%';
          img.setAttribute('width', '48');
          img.setAttribute('height', '48');
      });

      // Raw-text elements whose text would end them: text, never markup.
      neutralizeRawText(documentClone);

      // Featured image: read from the prepared clone BEFORE Readability
      // rewrites it, so the lazy-image swaps above still count. It used
      // to see them only because they were made on the live page.
      const featuredImage = ContentExtractor.extractFeaturedImage(documentClone);

      // Unwrap inline glossary/footnote popups before Readability runs.
      // Sites like josephsmithpapers.org wrap inline person/place names in
      // <aside class="popup-wrapper">. Readability's `unlikelyCandidates`
      // blocklist matches the literal substring "popup", so it deletes the
      // whole <aside> — visible name included — leaving dangling
      // punctuation ("organized a council in , Illinois"). See JOURNAL
      // 2026-06-06.
      ContentExtractor._unwrapInlinePopups(documentClone);
      stripOverlayNodes(documentClone);

      // Readability is now bundled via npm import
      {
        const article = ContentExtractor._parseArticle(documentClone);

        if (!article || article.textContent.length < CONFIG.extraction.min_content_length) {
          console.log('[NAC] Readability extraction failed or content too short');
          return null;
        }
        
        // Post-process extracted content to fix image URLs. Re-parsed in
        // the (inert) clone, never the live page: the clone keeps the
        // page's URL and <base>, so img.src below resolves the same.
        const tempDiv = documentClone.createElement('div');
        tempDiv.innerHTML = article.content;

        tempDiv.querySelectorAll('img').forEach(img => {
            let src = img.getAttribute('src') || '';
            
            // Fix relative URLs
            if (src && !src.startsWith('http') && !src.startsWith('data:') && !src.startsWith('//')) {
                try { src = new URL(src, window.location.href).href; } catch(e) {}
                img.src = src;
            }
            
            // Fix protocol-relative URLs
            if (src.startsWith('//')) {
                img.src = window.location.protocol + src;
            }
            
            // Fix lazy-loaded images that Readability missed
            if (!src || src.includes('data:') || src.includes('placeholder') || src.includes('blank')) {
                const lazySrc = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') ||
                               img.getAttribute('data-original') || img.getAttribute('data-lazy');
                if (lazySrc) {
                    try { img.src = new URL(lazySrc, window.location.href).href; } catch(e) { img.src = lazySrc; }
                }
                
                // Try srcset
                if (!img.src || img.src.includes('data:')) {
                    const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset');
                    if (srcset) {
                        const firstUrl = srcset.split(',')[0].trim().split(/\s+/)[0];
                        if (firstUrl) {
                            try { img.src = new URL(firstUrl, window.location.href).href; } catch(e) { img.src = firstUrl; }
                        }
                    }
                }
            }
            
            // Remove images that still have no valid src
            if (!img.src || img.src === window.location.href || img.src === 'about:blank') {
                img.remove();
            }
        });

        article.content = tempDiv.innerHTML;
        
        // Add metadata
        article.url = ContentExtractor.getCanonicalUrl();
        article.domain = ContentExtractor.getDomain(article.url);
        article.extractedAt = Math.floor(Date.now() / 1000);

        // Outbound links — captured from the SAME cleaned body the
        // markdown derives from (tempDiv, post image fixes), so every
        // `link` tag names a link that survives into the capture.
        const outbound = ContentExtractor.extractOutboundLinks(
          tempDiv, window.location.href, article.domain);
        article.links = outbound.links;
        if (outbound.truncated) article.links_truncated = true;
        
        // Extract publication date
        const dateResult = ContentExtractor.extractPublishedDate();
        if (dateResult) {
          article.publishedAt = dateResult.timestamp;
          article.publishedAtSource = dateResult.source;
        }
        
        // Featured image (read from the clone above)
        article.featuredImage = featuredImage;
        
        // Extract publication icon (favicon)
        article.publicationIcon = ContentExtractor.extractPublicationIcon();

        // --- Phase 1: Enhanced article metadata ---

        // Structured data (JSON-LD / Schema.org + meta tag fallbacks)
        article.structuredData = ContentExtractor.extractStructuredData();

        // Word count
        article.wordCount = (article.textContent || '').split(/\s+/).filter(w => w.length > 0).length;

        // Reading time estimate (225 wpm average)
        article.readingTimeMinutes = Math.ceil(article.wordCount / 225);

        // Date modified
        article.dateModified = ContentExtractor.extractDateModified();

        // Section / category
        article.section = article.structuredData.section || null;

        // Keywords / tags
        article.keywords = article.structuredData.keywords || [];

        // Content language
        article.language = article.structuredData.language || null;

        // Enhanced paywall detection
        article.isPaywalled = article.structuredData.isAccessibleForFree === false ||
                              !!document.querySelector(
                                '[class*="paywall"], [class*="subscriber"], [data-paywall], ' +
                                '[class*="piano-offer"], [id*="piano"], [class*="tp-modal"], ' +         // Piano/Tinypass
                                '[class*="regwall"], [class*="registration-wall"], ' +                    // Registration walls
                                '[class*="gateway"], [class*="metered"], ' +                              // Metered paywalls
                                '.paywall-fade, [class*="truncated-content"], ' +                         // Gradient overlays
                                '.available-content + .paywall, [class*="PaywallBanner"], ' +             // Substack
                                '[class*="locked-content"], [data-testid*="paywall"]'                     // Generic
                              );

        // Post-extraction truncation detection
        if (!article.isPaywalled && article.structuredData.wordCount) {
          const claimedWords = parseInt(article.structuredData.wordCount);
          if (claimedWords > 0 && article.wordCount > 0 && article.wordCount / claimedWords < 0.3) {
            article.isPaywalled = true;
            console.log('[NAC] Paywall detected via truncation ratio:', article.wordCount, '/', claimedWords);
          }
        }

        // Medium metered paywall
        if (!article.isPaywalled) {
          const robotsMeta = document.querySelector('meta[name="robots"]')?.content || '';
          if (robotsMeta.includes('noindex') && window.location.hostname.includes('medium.com')) {
            article.isPaywalled = true;
          }
        }

        return article;
      }
    } catch (e) {
      console.error('[NAC] Article extraction failed:', e);
      return ContentExtractor.extractSimple();
    }
  },

  // Readability over the detached clone. Its own seam so a test can
  // drive extractArticle past the parse on stub documents (no jsdom).
  _parseArticle: (doc) => new Readability(doc).parse(),

  // Unwrap inline glossary/footnote popups so the visible reference text
  // survives Readability. Targets the josephsmithpapers.org shape:
  //
  //   <aside class="popup-wrapper">
  //     <a class="reference staticPopup" title="Nauvoo, Illinois">Nauvoo</a>
  //     <div class="popup-content">…hover blurb…</div>
  //   </aside>
  //
  // Readability's `unlikelyCandidates` regex matches "popup", so it strips
  // the whole <aside> and the inline name vanishes. We replace each wrapper
  // with its reference link's visible text (e.g. "Nauvoo"), and drop
  // editorial-note markers (footnote superscripts) entirely so they don't
  // litter the prose. Operates on the detached clone, never the live page.
  // Best-effort: any failure here must not block extraction.
  _unwrapInlinePopups: (root) => {
    let unwrapped = 0;
    try {
      if (!root || typeof root.querySelectorAll !== 'function') return 0;
      // A Document exposes createTextNode directly; an Element does not, so
      // fall back to its ownerDocument.
      const doc = (typeof root.createTextNode === 'function') ? root : root.ownerDocument;
      const wrappers = root.querySelectorAll('aside.popup-wrapper');
      Array.prototype.forEach.call(wrappers, (wrap) => {
        // The first anchor in document order is the visible reference; the
        // hover blurb's links live later inside .popup-content.
        const ref = wrap.querySelector('a.reference, a.staticPopup');
        const cls = (ref && ref.className) || '';
        const label = ref ? (ref.textContent || '').trim() : '';
        if (label && !/editorial-note/.test(cls)) {
          wrap.replaceWith(doc.createTextNode(label));
          unwrapped++;
        } else {
          // Footnote-number markers and empty wrappers: remove outright.
          wrap.remove();
        }
      });
    } catch (_) { /* never block extraction on a popup-unwrap failure */ }
    return unwrapped;
  },

  // Simple fallback extraction
  extractSimple: () => {
    const title = document.querySelector('h1')?.textContent?.trim() ||
                  document.querySelector('meta[property="og:title"]')?.content ||
                  document.title;
    
    const byline = document.querySelector('meta[name="author"]')?.content ||
                   document.querySelector('.author')?.textContent?.trim() || '';
    
    const content = document.querySelector('article')?.innerHTML ||
                   document.querySelector('.post-content')?.innerHTML ||
                   document.querySelector('.entry-content')?.innerHTML ||
                   document.body.innerHTML;
    
    return {
      title,
      byline,
      content,
      textContent: content.replace(/<[^>]+>/g, ''),
      url: ContentExtractor.getCanonicalUrl(),
      domain: ContentExtractor.getDomain(window.location.href),
      extractedAt: Math.floor(Date.now() / 1000)
    };
  },

  // Get canonical URL with validation and cleaning
  getCanonicalUrl: () => ContentExtractor.normalizeUrl(ContentExtractor.getRawCanonicalUrl()),
  // Discovery needs the original parameter order before normalization.
  getRawCanonicalUrl: () => {
    // 1. Canonical URL — most authoritative
    const canonical = document.querySelector('link[rel="canonical"]');
    if (canonical && canonical.href) {
      try {
        const url = new URL(canonical.href);
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          return canonical.href;
        }
      } catch (e) { /* invalid URL, skip */ }
    }

    // 2. Open Graph URL — second most reliable
    const ogUrl = document.querySelector('meta[property="og:url"]');
    if (ogUrl && ogUrl.content) {
      try {
        const url = new URL(ogUrl.content);
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          return ogUrl.content;
        }
      } catch (e) { /* invalid URL, skip */ }
    }

    // 3. Current page URL — fallback, clean tracking params
    return window.location.href;
  },

  // Extract domain from URL
  getDomain: (url) => {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch (e) {
      return '';
    }
  },

  // Extraction over a FETCHED HTML string (Phase 18 C2 tail) — the
  // seam the arXiv handler's ar5iv full-text preference runs through.
  // Same Readability contract as the live-DOM path: `content` stays
  // HTML at capture time (markdown happens downstream in
  // event-builder). A <base> element makes the fetched page's relative
  // image/link URLs resolve against its own origin, and outbound links
  // are extracted from the SAME parsed body so the `link` tags a later
  // publish emits describe the adopted text, not the page it replaced
  // (wire-bound — see arxiv.js's adopt block). `ownHost` is the fetched
  // URL's host, so a rendition's internal anchors mark `internal` and
  // never publish. Null on any failure — callers fail open.
  extractFromHtmlString: (html, baseUrl) => {
    try {
      const parsedDoc = new DOMParser().parseFromString(String(html || ''), 'text/html');
      if (baseUrl && parsedDoc.head) {
        const base = parsedDoc.createElement('base');
        base.setAttribute('href', baseUrl);
        parsedDoc.head.insertBefore(base, parsedDoc.head.firstChild);
      }
      const parsed = new Readability(parsedDoc).parse();
      if (!parsed || !parsed.content || !parsed.textContent) return null;
      const out = {
        content: parsed.content,
        textContent: parsed.textContent,
        title: parsed.title || ''
      };
      try {
        const bodyDiv = parsedDoc.createElement('div');
        bodyDiv.innerHTML = parsed.content;
        let ownHost = '';
        try { ownHost = new URL(baseUrl).hostname; } catch (_) { /* no host */ }
        const outbound = ContentExtractor.extractOutboundLinks(bodyDiv, baseUrl, ownHost);
        out.links = outbound.links;
        if (outbound.truncated) out.links_truncated = true;
      } catch (_) { /* links stay absent — arxiv.js nulls them honestly */ }
      return out;
    } catch (_) {
      return null;
    }
  },

  // Outbound links (docs/NIP_DRAFT.md `link` tags): every
  // http(s) anchor in the extracted body, deduped through the unified
  // normalizer so a link and its tracking-param variant count as ONE
  // target. Pure over the passed root (no document/global reads) so
  // tests drive it with stub elements. `internal` is hostname-sans-www
  // equality with the article's own host — a documented approximation
  // (blog.example.com → example.com reads as external). Capped in
  // document order with an honest `truncated` marker; repeat links to
  // an already-kept target still count toward that target's `count`.
  extractOutboundLinks: (rootEl, baseUrl, ownHost, { cap = 100 } = {}) => {
    const links = new Map();   // normalized url → {url, text, count, internal}
    let truncated = false;
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') {
      return { links: [], truncated };
    }
    const own = String(ownHost || '').toLowerCase().replace(/^www\./, '');
    for (const a of rootEl.querySelectorAll('a[href]')) {
      const raw = (a.getAttribute ? a.getAttribute('href') : a.href) || '';
      if (!raw || raw.startsWith('#')) continue;
      let abs;
      try { abs = new URL(raw, baseUrl || undefined); } catch (e) { continue; }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
      const url = normalize(abs.href);
      const existing = links.get(url);
      if (existing) { existing.count += 1; continue; }
      if (links.size >= cap) { truncated = true; continue; }
      const host = abs.hostname.toLowerCase().replace(/^www\./, '');
      const text = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      links.set(url, { url, text, count: 1, internal: !!own && host === own });
    }
    return { links: [...links.values()], truncated };
  },

  // Normalize URL — delegates to the ONE NIP-73 normalizer so article
  // identity (d-tags via getCanonicalUrl) and every downstream join
  // (claims, assessments, forensics, archive rows) agree on the
  // canonical form of a URL. The legacy in-place list diverged from it
  // (no param sorting, its own tracking set, a keep-some-anchors hash
  // heuristic); unification means a page whose URL carries sortable or
  // now-stripped params derives a DIFFERENT d-tag than a pre-2026-07
  // capture of the same page — accepted, see JOURNAL 2026-07-09.
  // Also accepted, in the COLLAPSE direction: the old heuristic kept
  // word-like anchors, so anchor-only addressing (page#article-1 vs
  // page#article-2 via the location fallback) produced two d-tags;
  // those now collapse to one, and the later capture replaces the
  // earlier on relays (30023 is addressable).
  normalizeUrl: (url) => normalize(url),

  // Extract published date
  extractPublishedDate: () => {
    // Try JSON-LD
    const jsonLdScripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of jsonLdScripts) {
      try {
        const data = JSON.parse(script.textContent);
        const articles = Array.isArray(data) ? data : [data];
        for (const item of articles) {
          if (item['@type'] === 'Article' || item['@type'] === 'NewsArticle' || item['@type'] === 'BlogPosting') {
            if (item.datePublished) {
              const date = new Date(item.datePublished);
              if (!isNaN(date.getTime())) {
                return { timestamp: Math.floor(date.getTime() / 1000), source: 'json-ld' };
              }
            }
          }
        }
      } catch (e) {
        // Continue to next
      }
    }
    
    // Try meta tags
    const metaSelectors = [
      'meta[property="article:published_time"]',
      'meta[name="publication_date"]',
      'meta[name="date"]'
    ];
    
    for (const selector of metaSelectors) {
      const meta = document.querySelector(selector);
      if (meta && meta.content) {
        const date = new Date(meta.content);
        if (!isNaN(date.getTime())) {
          return { timestamp: Math.floor(date.getTime() / 1000), source: 'meta-tag' };
        }
      }
    }
    
    // Try time elements
    const timeEl = document.querySelector('article time[datetime], .post time[datetime]');
    if (timeEl) {
      const datetime = timeEl.getAttribute('datetime');
      const date = new Date(datetime);
      if (!isNaN(date.getTime())) {
        return { timestamp: Math.floor(date.getTime() / 1000), source: 'time-element' };
      }
    }
    
    return null;
  },

  // Extract featured image. `root` is the document read: the capture
  // passes its prepared clone; the default is the live page.
  extractFeaturedImage: (root = document, baseUrl = window.location.href) => {
    const selectors = [
      'meta[property="og:image"]',
      'meta[name="twitter:image"]',
      'article img',
      '.featured-image img'
    ];
    
    for (const selector of selectors) {
      const element = root.querySelector(selector);
      if (element) {
        const src = element.getAttribute('content') || element.getAttribute('src');
        if (src) {
          try {
            return new URL(src, baseUrl).href;
          } catch (e) {
            continue;
          }
        }
      }
    }
    
    return null;
  },

  // Convert HTML to Markdown (Turndown bundled via npm)
  htmlToMarkdown: (html) => {
    try {
      const turndown = new TurndownService({
        headingStyle: 'atx',
        hr: '---',
        bulletListMarker: '-',
        codeBlockStyle: 'fenced',
        emDelimiter: '*'
      });

      // Use GFM plugin for tables, strikethrough, task lists
      turndown.use(gfm);

        // Phase 18 C1 — complex tables (rowspan/colspan, nested,
        // captions, multi-row headers, block cells) can't survive GFM;
        // preserve them as sanitized HTML islands instead of mangling.
        // Simple grids still take the GFM pipe-table path (addRule
        // outranks the plugin only where this filter matches).
        turndown.addRule('complexTable', {
          filter: (node) => node.nodeName === 'TABLE' && isComplexTable(node),
          replacement: (content, node) => {
            const html = sanitizeIslandNode(node, 'table');
            return html ? '\n\n' + wrapIsland(html, 'table') + '\n\n' : content;
          }
        });

        // Phase 18 C1 — math. Recover the author's TeX where the
        // renderer preserved it (KaTeX annotation, MathJax v2 script
        // tags); fall back to a sanitized MathML island; never emit
        // the rendered glyph soup.
        turndown.addRule('katexMath', {
          filter: (node) => node.nodeName === 'SPAN' && node.classList &&
            (node.classList.contains('katex-display') || node.classList.contains('katex')),
          replacement: (content, node) => {
            const display = node.classList.contains('katex-display');
            const ann = node.querySelector && node.querySelector('annotation[encoding="application/x-tex"]');
            const tex = ann && ann.textContent ? ann.textContent.trim() : '';
            if (tex) return display ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
            const math = node.querySelector && node.querySelector('math');
            const island = math ? sanitizeIslandNode(math, 'math') : '';
            if (island) return (display ? '\n\n' : ' ') + wrapIsland(island, 'math') + (display ? '\n\n' : ' ');
            return content;
          }
        });
        turndown.addRule('mathjax2Source', {
          filter: (node) => node.nodeName === 'SCRIPT' && /^math\/tex/.test(node.getAttribute('type') || ''),
          replacement: (content, node) => {
            const tex = (node.textContent || '').trim();
            if (!tex) return '';
            const display = /mode\s*=\s*display/.test(node.getAttribute('type') || '');
            return display ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
          }
        });
        // MathJax v2 renders alongside its source script — drop the
        // rendered copies so the TeX isn't emitted twice.
        turndown.addRule('mathjax2Rendered', {
          filter: (node) => node.classList
            && (node.classList.contains('MathJax') || node.classList.contains('MathJax_Preview')
                || node.classList.contains('MathJax_Display')),
          replacement: () => ''
        });
        turndown.addRule('mathjax3Container', {
          filter: (node) => node.nodeName === 'MJX-CONTAINER',
          replacement: (content, node) => {
            const display = node.getAttribute('display') === 'true';
            const math = node.querySelector && node.querySelector('math');
            const island = math ? sanitizeIslandNode(math, 'math') : '';
            if (island) return (display ? '\n\n' : ' ') + wrapIsland(island, 'math') + (display ? '\n\n' : ' ');
            const label = node.getAttribute('aria-label') || '';
            return label ? ` ${label} ` : '';
          }
        });
        turndown.addRule('mathmlIsland', {
          filter: (node) => node.nodeName.toLowerCase() === 'math',
          replacement: (content, node) => {
            const island = sanitizeIslandNode(node, 'math');
            return island ? ' ' + wrapIsland(island, 'math') + ' ' : content;
          }
        });

        // Preserve images with alt text and src (with lazy-load fallback)
        turndown.addRule('images', {
          filter: 'img',
          replacement: (content, node) => {
            // Phase 18 C4.2 — archived PDF figures render with a
            // session-scoped blob: src; the durable identity is the
            // content address in data-xray-figure. Round-trip THAT,
            // never the blob URL.
            const figureHash = node.getAttribute('data-xray-figure');
            if (figureHash) {
              const figAlt = node.getAttribute('alt') || '';
              return `![${figAlt}](xray-figure:${figureHash})`;
            }
            // Blossom-hydrated inline images render from the archived Blossom
            // URL while preserving their original URL on data-xray-origin-src
            // so HTML→Markdown round-trips keep the canonical article hash (`x`)
            // stable and never leak local loopback Blossom URLs into Markdown.
            let src = node.getAttribute('data-xray-origin-src') || node.getAttribute('src') || '';
            
            // Fallback to data-src, data-lazy-src, srcset
            if (!src || src.includes('data:') || src.includes('placeholder') || src.includes('blank')) {
              const dataSrc = node.getAttribute('data-src') || node.getAttribute('data-lazy-src') || node.getAttribute('data-original') || '';
              const srcset = node.getAttribute('srcset') || node.getAttribute('data-srcset') || '';
              
              if (dataSrc) {
                src = dataSrc;
              } else if (srcset) {
                src = srcset.split(',')[0].trim().split(/\s+/)[0];
              }
            }
            
            if (!src) return '';
            
            // Resolve relative URL
            try { src = new URL(src, window.location.href).href; } catch(e) {}
            
            const alt = node.getAttribute('alt') || '';
            const title = node.getAttribute('title');
            const width = parseInt(node.getAttribute('width')) || 0;
            const height = parseInt(node.getAttribute('height')) || width;

            // Fix D: Keep small images as inline HTML to preserve dimensions
            if (width > 0 && width < 100) {
              const radius = width < 60 ? '50%' : '4px';
              return `<img src="${src}" alt="${alt}" width="${width}" height="${height}" style="display:inline-block;vertical-align:middle;border-radius:${radius}">`;
            }

            if (title) {
              return `![${alt}](${src} "${title}")`;
            }
            return `![${alt}](${src})`;
          }
        });

        // Preserve figure/figcaption as image + italic caption (with lazy-load fallback)
        turndown.addRule('figure', {
          filter: 'figure',
          replacement: (content, node) => {
            const img = node.querySelector('img');
            const caption = node.querySelector('figcaption');
            let result = '';
            if (img) {
              const alt = img.getAttribute('alt') || caption?.textContent?.trim() || '';
              const figureHash = img.getAttribute('data-xray-figure');
              let src = figureHash
                ? `xray-figure:${figureHash}`
                : (img.getAttribute('data-xray-origin-src') || img.getAttribute('src') || '');
              
              // Fallback to data-src, data-lazy-src, srcset
              if (!figureHash && (!src || src.includes('data:') || src.includes('placeholder') || src.includes('blank'))) {
                const dataSrc = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || '';
                const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
                
                if (dataSrc) {
                  src = dataSrc;
                } else if (srcset) {
                  src = srcset.split(',')[0].trim().split(/\s+/)[0];
                }
              }
              
              if (!figureHash) {
                try { src = new URL(src, window.location.href).href; } catch (e) { /* keep original */ }
              }
              if (src) result += `![${alt}](${src})`;
            }
            if (caption) {
              result += '\n*' + caption.textContent.trim() + '*';
            }
            return '\n\n' + result + '\n\n';
          }
        });

        // Preserve video/iframe embeds as links
        turndown.addRule('iframeEmbed', {
          filter: ['iframe', 'video'],
          replacement: (content, node) => {
            const src = node.getAttribute('src') || '';
            if (!src) return '';
            let absoluteSrc = src;
            try { absoluteSrc = new URL(src, window.location.href).href; } catch (e) { /* keep original */ }
            return `\n\n[Embedded media](${absoluteSrc})\n\n`;
          }
        });

        // Keep line breaks within paragraphs
        turndown.addRule('lineBreak', {
          filter: 'br',
          replacement: () => '  \n'
        });

        // Handle embedded tweet blockquotes
        turndown.addRule('tweetEmbed', {
          filter: function(node) {
            return (node.nodeName === 'BLOCKQUOTE' &&
                    (node.classList.contains('twitter-tweet') ||
                     node.classList.contains('xr-tweet-embed') ||
                     node.getAttribute('data-tweet-url')));
          },
          // The tweet's text and author are the page's (and the tweet
          // author's) words: escaped with Turndown's own escape, line by
          // line, exactly as an ordinary paragraph's text is, so they
          // plant nothing an ordinary paragraph would not. A CommonMark
          // renderer shows them as text. X-Ray's markdownToHtml ignores
          // backslash escapes, so there an escaped "[x](url)" is still a
          // live link, as in any paragraph (JOURNAL 2026-09-30).
          replacement: function(content, node) {
            const tweetUrl = tweetLinkUrl(node.getAttribute('data-tweet-url'));
            const paragraphs = [];
            Array.from(node.querySelectorAll('p')).forEach(p => {
              paragraphs.push(...tweetParagraphs(tweetTextOf(p)));
            });
            const footer = node.querySelector('footer');
            const authorName = (node.getAttribute('data-tweet-author') ||
                                footer?.textContent?.replace(/^—\s*/, '') || '').replace(/\s+/g, ' ').trim();

            let md = '> 🐦 **Tweet';
            if (authorName) md += ` by ${turndown.escape(authorName)}`;
            md += '**\n';
            md += '> \n';

            // Add tweet text as blockquote lines: a hard break ("  ")
            // between the lines of a paragraph, a "> " line between paragraphs
            paragraphs.forEach((lines, i) => {
              if (i) md += '> \n';
              lines.forEach((line, j) => {
                md += `> ${turndown.escape(line)}${j < lines.length - 1 ? '  ' : ''}\n`;
              });
            });

            if (tweetUrl) {
              if (paragraphs.length) md += '> \n';
              md += `> [View on Twitter/X](${tweetUrl})\n`;
            }

            return '\n' + md + '\n';
          }
        });

        // Handle Facebook post blocks
        turndown.addRule('facebookPost', {
          filter: function(node) {
            return node.nodeName === 'DIV' && node.classList.contains('xr-facebook-post');
          },
          replacement: function(content, node) {
            const authorName = node.querySelector('.xr-fb-author-name')?.textContent?.trim() || '';
            const timestamp = node.querySelector('.xr-fb-timestamp')?.textContent?.trim() || '';
            const postText = node.querySelector('.xr-fb-text')?.textContent?.trim() || '';

            let md = '> 📘 **Facebook Post';
            if (authorName) md += ` by ${authorName}`;
            md += '**\n> \n';

            if (postText) {
              postText.split('\n').forEach(line => {
                md += `> ${line}\n`;
              });
            }

            if (timestamp) {
              md += '> \n';
              md += `> *${timestamp}*\n`;
            }

            // Include images
            const images = node.querySelectorAll('.xr-fb-image');
            images.forEach(img => {
              const src = img.getAttribute('src') || '';
              if (src) md += `> \n> ![Post image](${src})\n`;
            });

            // Include shared links
            const links = node.querySelectorAll('.xr-fb-link');
            links.forEach(link => {
              const href = link.getAttribute('href') || '';
              const text = link.textContent?.trim() || href;
              if (href) md += `> \n> [${text}](${href})\n`;
            });

            return '\n' + md + '\n';
          }
        });

        // Handle Instagram post blocks
        turndown.addRule('instagramPost', {
          filter: function(node) {
            return node.nodeName === 'DIV' && node.classList.contains('xr-instagram-post');
          },
          replacement: function(content, node) {
            const authorName = node.querySelector('.xr-ig-author-name')?.textContent?.trim() || '';
            const timestamp = node.querySelector('.xr-ig-timestamp')?.textContent?.trim() || '';
            const captionEl = node.querySelector('.xr-ig-caption');
            let caption = captionEl?.textContent?.trim() || '';

            let md = '> 📷 **Instagram Post';
            if (authorName) md += ` by ${authorName}`;
            md += '**\n> \n';

            // Include images
            const images = node.querySelectorAll('.xr-ig-image');
            images.forEach(img => {
              const src = img.getAttribute('src') || '';
              if (src) md += `> ![Instagram media](${src})\n> \n`;
            });

            if (caption) {
              // Remove the author name prefix if present (it's in a separate span)
              if (authorName && caption.startsWith(authorName)) {
                caption = caption.substring(authorName.length).trim();
              }
              caption.split('\n').forEach(line => {
                md += `> ${line}\n`;
              });
            }

            if (timestamp) {
              md += '> \n';
              md += `> *${timestamp}*\n`;
            }

            return '\n' + md + '\n';
          }
        });

      return turndown.turndown(html);
    } catch (e) {
      console.error('[NAC] Markdown conversion failed:', e);
      return ContentExtractor._fallbackHtmlToMarkdown(html);
    }
  },

  // Fallback HTML-to-Markdown when Turndown is not loaded
  // Preserves headings, paragraphs, images, links, lists, blockquotes, emphasis
  _fallbackHtmlToMarkdown: (html) => {
    let md = html;

    // Normalize line breaks
    md = md.replace(/\r\n?/g, '\n');

    // Headings
    md = md.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n\n# $1\n\n');
    md = md.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n\n## $1\n\n');
    md = md.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n\n### $1\n\n');
    md = md.replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, '\n\n#### $1\n\n');
    md = md.replace(/<h5[^>]*>([\s\S]*?)<\/h5>/gi, '\n\n##### $1\n\n');
    md = md.replace(/<h6[^>]*>([\s\S]*?)<\/h6>/gi, '\n\n###### $1\n\n');

    // Images — extract alt and src, resolve to absolute URL
    md = md.replace(/<img[^>]*\bsrc=["']([^"']+)["'][^>]*\balt=["']([^"']*)["'][^>]*\/?>/gi, (m, src, alt) => {
      try { src = new URL(src, window.location.href).href; } catch (e) {}
      return `\n\n![${alt}](${src})\n\n`;
    });
    md = md.replace(/<img[^>]*\balt=["']([^"']*)["'][^>]*\bsrc=["']([^"']+)["'][^>]*\/?>/gi, (m, alt, src) => {
      try { src = new URL(src, window.location.href).href; } catch (e) {}
      return `\n\n![${alt}](${src})\n\n`;
    });
    // img with src only (no alt)
    md = md.replace(/<img[^>]*\bsrc=["']([^"']+)["'][^>]*\/?>/gi, (m, src) => {
      try { src = new URL(src, window.location.href).href; } catch (e) {}
      return `\n\n![](${src})\n\n`;
    });

    // Links
    md = md.replace(/<a[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');

    // Bold / Strong
    md = md.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');

    // Italic / Emphasis
    md = md.replace(/<(em|i)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi, '*$2*');

    // Blockquotes
    md = md.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (m, inner) => {
      const lines = inner.replace(/<[^>]+>/g, '').trim().split('\n');
      return '\n\n' + lines.map(l => '> ' + l.trim()).join('\n') + '\n\n';
    });

    // Unordered list items
    md = md.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, inner) => {
      return '- ' + inner.replace(/<[^>]+>/g, '').trim() + '\n';
    });
    md = md.replace(/<\/?[uo]l[^>]*>/gi, '\n');

    // Horizontal rules
    md = md.replace(/<hr[^>]*\/?>/gi, '\n\n---\n\n');

    // Paragraphs and divs → double newline
    md = md.replace(/<\/p>/gi, '\n\n');
    md = md.replace(/<p[^>]*>/gi, '');
    md = md.replace(/<br\s*\/?>/gi, '  \n');

    // Code blocks
    md = md.replace(/<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi, '\n\n```\n$1\n```\n\n');
    md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');

    // Strip remaining tags
    md = md.replace(/<[^>]+>/g, '');

    // Decode HTML entities
    md = md.replace(/&amp;/g, '&');
    md = md.replace(/&lt;/g, '<');
    md = md.replace(/&gt;/g, '>');
    md = md.replace(/&quot;/g, '"');
    md = md.replace(/&#039;/g, "'");
    md = md.replace(/&nbsp;/g, ' ');

    // Clean up excessive whitespace (but preserve double newlines for paragraphs)
    md = md.replace(/\n{3,}/g, '\n\n');
    md = md.trim();

    return md;
  },

  // Convert Markdown to HTML (lightweight renderer)
  // Handles the subset of markdown that htmlToMarkdown() produces
  markdownToHtml: (markdown) => {
    if (!markdown) return '';
    let html = markdown;

    // Phase 18 C1 — pull HTML islands (complex tables / MathML) out
    // BEFORE escaping. They are re-sanitized through the allowlist at
    // injection below: markdown may be foreign (relay round-trips),
    // so the fence is never a trust boundary.
    const islands = [];
    html = html.replace(islandPattern(), (m, profile, body) => {
      islands.push({ profile, body });
      return `\u0000XRISLAND${islands.length - 1}\u0000`;
    });

    // Escape HTML entities in the source (but preserve existing HTML-like structures minimally)
    html = html.replace(/&/g, '&amp;');
    html = html.replace(/</g, '&lt;');
    html = html.replace(/>/g, '&gt;');

    // Code blocks (fenced) — must be done before other block-level processing
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (m, lang, code) => {
      return `\n<pre><code>${code.trimEnd()}</code></pre>\n`;
    });

    // Code blocks (indented, 4 spaces) — collect consecutive indented lines
    html = html.replace(/(?:^|\n)((?:    .+\n?)+)/g, (m, block) => {
      const code = block.replace(/^    /gm, '');
      return `\n<pre><code>${code.trimEnd()}</code></pre>\n`;
    });

    // Inline code (must be before other inline processing)
    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');

    // Horizontal rules
    html = html.replace(/^---+$/gm, '<hr>');

    // Headings (atx style)
    html = html.replace(/^###### (.+)$/gm, '<h6>$1</h6>');
    html = html.replace(/^##### (.+)$/gm, '<h5>$1</h5>');
    html = html.replace(/^#### (.+)$/gm, '<h4>$1</h4>');
    html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
    html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
    html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');

    // Images (must be before links). Attribute values are quote-escaped
    // and the target scheme-checked: this markdown is not a trust
    // boundary (relay round-trips, model-authored vision-note text),
    // and these values land in attributes headed for innerHTML — an
    // embedded quote in the target is an attribute breakout, and a
    // javascript:/data:text target is script.
    html = html.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (m, alt, src, title) => {
      const safeSrc = sanitizeMdUrl(src);
      if (!safeSrc) return '';
      const titleAttr = title ? ` title="${title.replace(/"/g, '&quot;')}"` : '';
      return `<img src="${safeSrc}" alt="${alt.replace(/"/g, '&quot;')}"${titleAttr}>`;
    });

    // Links — same guard; a rejected target degrades to its bare text.
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, text, href) => {
      const safeHref = sanitizeMdUrl(href);
      if (!safeHref) return text;
      return `<a href="${safeHref}">${text}</a>`;
    });

    // Bold and italic (bold first to handle ***)
    html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');

    // Blockquotes — collect consecutive > lines into one blockquote
    html = html.replace(/(?:^&gt; .+$\n?)+/gm, (block) => {
      const inner = block.replace(/^&gt; ?/gm, '').trim();
      return `<blockquote><p>${inner}</p></blockquote>\n`;
    });

    // Unordered lists — collect consecutive - or * list items
    html = html.replace(/(?:^[\-\*] .+$\n?)+/gm, (block) => {
      const items = block.trim().split('\n').map(line => {
        const text = line.replace(/^[\-\*] /, '');
        return `<li>${text}</li>`;
      }).join('\n');
      return `<ul>\n${items}\n</ul>\n`;
    });

    // Ordered lists — collect consecutive numbered items. The start
    // number is preserved via the <ol start> attribute (turndown reads
    // it back), so a filing's "14./15./23." numbered paragraphs are
    // not silently renumbered to "1." by a display/publish round trip
    // — paragraph-number citations are load-bearing in legal documents.
    html = html.replace(/(?:^\d+\. .+$\n?)+/gm, (block) => {
      const lines = block.trim().split('\n');
      const start = parseInt(lines[0], 10);
      const items = lines.map(line => {
        const text = line.replace(/^\d+\. /, '');
        return `<li>${text}</li>`;
      }).join('\n');
      const startAttr = Number.isFinite(start) && start !== 1 ? ` start="${start}"` : '';
      return `<ol${startAttr}>\n${items}\n</ol>\n`;
    });

    // Line breaks (two trailing spaces)
    html = html.replace(/ {2}\n/g, '<br>\n');

    // Paragraphs — split by double newlines, wrap non-block content in <p>
    const blocks = html.split(/\n{2,}/);
    html = blocks.map(block => {
      block = block.trim();
      if (!block) return '';
      // Don't wrap block-level elements
      if (/^<(?:h[1-6]|p|ul|ol|li|blockquote|pre|hr|img|div)/i.test(block)) {
        return block;
      }
      return `<p>${block}</p>`;
    }).filter(Boolean).join('\n\n');

    // Phase 18 C1 — inject islands, re-sanitized. A block-level island
    // that got paragraph-wrapped is unwrapped first; a body that can't
    // be sanitized renders as escaped text, never as markup.
    if (islands.length) {
      html = html.replace(/<p>(\u0000XRISLAND\d+\u0000)<\/p>/g, '$1');
      html = html.replace(/\u0000XRISLAND(\d+)\u0000/g, (m, i) => {
        const island = islands[Number(i)];
        if (!island) return '';
        const safe = sanitizeIslandString(island.body, island.profile);
        if (safe != null) return safe;
        return island.body
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      });
    }

    return html;
  },

  // Extract publication favicon/icon
  extractPublicationIcon: () => {
    const selectors = [
      'link[rel="apple-touch-icon"][sizes="180x180"]',
      'link[rel="apple-touch-icon"]',
      'link[rel="icon"][sizes="192x192"]',
      'link[rel="icon"][sizes="128x128"]',
      'link[rel="icon"][type="image/png"]',
      'link[rel="icon"]',
      'link[rel="shortcut icon"]'
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el?.href) {
        try { return new URL(el.href, window.location.href).href; } catch(e) {}
      }
    }
    // Fallback to /favicon.ico
    try { return new URL('/favicon.ico', window.location.href).href; } catch(e) {}
    return null;
  },

  // Extract structured data from JSON-LD and meta tags
  extractStructuredData: () => {
    const data = {};

    // Try JSON-LD first
    document.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
      try {
        const json = JSON.parse(script.textContent);
        // Handle @graph arrays and top-level objects
        const candidates = json['@graph'] ? json['@graph'] : (Array.isArray(json) ? json : [json]);
        const article = candidates.find(item =>
          ['NewsArticle', 'Article', 'BlogPosting', 'OpinionPiece', 'Report', 'ScholarlyArticle', 'TechArticle', 'AnalysisNewsArticle', 'ReportageNewsArticle'].includes(item['@type'])
        );
        if (article) {
          data.type = article['@type'];
          data.dateModified = article.dateModified || null;
          data.section = article.articleSection || null;
          data.keywords = article.keywords || [];
          if (typeof data.keywords === 'string') {
            data.keywords = data.keywords.split(',').map(k => k.trim()).filter(k => k);
          }
          data.wordCount = article.wordCount || null;
          data.language = article.inLanguage || null;
          data.isAccessibleForFree = article.isAccessibleForFree != null ? article.isAccessibleForFree : null;
          data.isPartOf = article.isPartOf?.name || null;
          if (article.publisher) {
            data.publisher = {
              name: article.publisher.name || null,
              logo: article.publisher.logo?.url || article.publisher.logo || null,
              url: article.publisher.url || null
            };
          }
        }
      } catch (e) { /* malformed JSON-LD, skip */ }
    });

    // Fallback to meta tags for missing fields
    if (!data.section) {
      data.section = document.querySelector('meta[property="article:section"]')?.content ||
                     document.querySelector('meta[name="article:section"]')?.content || null;
    }
    if (!data.keywords?.length) {
      const kw = document.querySelector('meta[name="keywords"]')?.content ||
                 document.querySelector('meta[property="article:tag"]')?.content;
      if (kw) data.keywords = kw.split(',').map(k => k.trim()).filter(k => k);
    }
    if (!data.keywords) data.keywords = [];
    if (!data.language) {
      data.language = document.documentElement.lang ||
                      document.querySelector('meta[http-equiv="content-language"]')?.content || null;
    }

    return data;
  },

  // Extract date modified from JSON-LD, meta tags, or time elements
  extractDateModified: () => {
    // Try JSON-LD
    const jsonLdScripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of jsonLdScripts) {
      try {
        const json = JSON.parse(script.textContent);
        const candidates = json['@graph'] ? json['@graph'] : (Array.isArray(json) ? json : [json]);
        for (const item of candidates) {
          if (item.dateModified) {
            const date = new Date(item.dateModified);
            if (!isNaN(date.getTime())) {
              return item.dateModified;
            }
          }
        }
      } catch (e) { /* skip */ }
    }

    // Try meta tags
    const metaSelectors = [
      'meta[property="article:modified_time"]',
      'meta[name="last-modified"]',
      'meta[name="dcterms.modified"]',
      'meta[property="og:updated_time"]'
    ];
    for (const selector of metaSelectors) {
      const meta = document.querySelector(selector);
      if (meta?.content) {
        const date = new Date(meta.content);
        if (!isNaN(date.getTime())) {
          return meta.content;
        }
      }
    }

    // Try time elements with specific attributes
    const timeEl = document.querySelector('time[itemprop="dateModified"], time.updated, time.modified');
    if (timeEl) {
      const dt = timeEl.getAttribute('datetime');
      if (dt) {
        const date = new Date(dt);
        if (!isNaN(date.getTime())) return dt;
      }
    }

    return null;
  },

  // ----------------------------------------------------------------
  // Paywall + truncation detection — Phase 7 C3 (issue #18)
  // ----------------------------------------------------------------
  //
  // Returns a hint object:
  //
  //   { paywalled:  boolean,
  //     confidence: 0..1,
  //     signals:    string[]   // human-readable reasons }
  //
  // Caller decides what to do with it. Today the reader uses
  // `paywalled: true` to offer an archive-fallback flow (try cache,
  // then relay reconstruction) before showing the local extraction.
  //
  // Signals we look for:
  //   - JSON-LD `"isAccessibleForFree": false` — the most reliable
  //     indicator; schema.org standardized + used by WaPo / NYT /
  //     FT / Bloomberg / WSJ when they bother.
  //   - DOM classes commonly used by paywall vendors:
  //       .paywall, .subscribe-wall, .tp-modal (Piano), .tp-container,
  //       .tinypass, .tinypass-offer,
  //       class names containing "paywall"/"subscri"/"premium" on
  //       overlay-shaped elements.
  //   - Truncation ratio: extracted text length < 40% of the total
  //     visible text on page (paywalls usually leave a preview + gate
  //     the rest, so Readability's body is much shorter than the raw
  //     page would suggest).
  //
  // The detector is conservative — false positives would send users
  // down the fallback flow for a normal article, so the confidence
  // threshold for `paywalled: true` is set at 0.5 (requires at least
  // one strong signal or two weak ones).
  detectPaywall: (extractedArticle) => {
    const signals = [];
    let confidence = 0;

    // --- 1. JSON-LD isAccessibleForFree ------------------------------
    try {
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const s of scripts) {
        let raw;
        try { raw = JSON.parse(s.textContent || ''); }
        catch (_) { continue; }
        const nodes = Array.isArray(raw) ? raw : [raw];
        for (const node of nodes) {
          if (!node || typeof node !== 'object') continue;
          if (node.isAccessibleForFree === false || node.isAccessibleForFree === 'False') {
            signals.push('json-ld isAccessibleForFree: false');
            confidence = Math.max(confidence, 0.95);
          }
          // Nested content-shaped objects (NewsArticle, WebPage, etc.)
          // sometimes wrap the flag one level deeper.
          if (node.mainEntity && node.mainEntity.isAccessibleForFree === false) {
            signals.push('json-ld mainEntity.isAccessibleForFree: false');
            confidence = Math.max(confidence, 0.95);
          }
        }
      }
    } catch (_) { /* best-effort */ }

    // --- 2. DOM class-name heuristics --------------------------------
    const PAYWALL_SELECTORS = [
      '.paywall', '.subscribe-wall', '.subscription-wall',
      '.tp-modal', '.tp-container', '.tp-backdrop',       // Piano
      '.tinypass', '.tinypass-offer',
      '[class*="paywall" i]',
      '[class*="subscribe" i][class*="wall" i]',
      '[data-testid*="paywall" i]',
      '[data-testid*="subscribe-wall" i]'
    ];
    for (const sel of PAYWALL_SELECTORS) {
      let els;
      try { els = document.querySelectorAll(sel); } catch (_) { continue; }
      if (els && els.length > 0) {
        // Weight by element visibility — hidden paywall shells are
        // common on pages that haven't triggered the gate yet.
        for (const el of els) {
          const style = window.getComputedStyle(el);
          const visible = style && style.display !== 'none' && style.visibility !== 'hidden' && el.offsetHeight > 0;
          if (visible) {
            signals.push(`DOM selector ${sel}`);
            confidence = Math.max(confidence, 0.7);
            break;
          }
        }
      }
    }

    // --- 3. Truncation ratio ----------------------------------------
    // Rough estimate: body.innerText length (all visible text on the
    // page) vs. Readability's extracted textContent length. Paywalls
    // leave a preview; the ratio stays low even when the page has
    // chrome around the article. We're looking for the reverse: a
    // page with a LOT of visible text where Readability only scored
    // a small fraction of it.
    try {
      const pageText = String(document.body && document.body.innerText || '').trim();
      const extractedText = String(extractedArticle && extractedArticle.textContent || '').trim();
      if (pageText.length > 1500 && extractedText.length > 0) {
        const ratio = extractedText.length / pageText.length;
        if (ratio < 0.25) {
          signals.push(`truncation ratio ${(ratio * 100).toFixed(1)}% — extracted body << page text`);
          confidence = Math.max(confidence, 0.5);
        } else if (ratio < 0.4) {
          signals.push(`truncation ratio ${(ratio * 100).toFixed(1)}% — borderline`);
          confidence = Math.max(confidence, 0.3);
        }
      }
    } catch (_) { /* best-effort */ }

    // --- 4. Content-length sanity check -----------------------------
    // Extracted text under ~500 chars on a page that claims to be a
    // news article probably means the paywall kicked in early.
    try {
      const extractedText = String(extractedArticle && extractedArticle.textContent || '').trim();
      if (extractedText.length > 0 && extractedText.length < 500) {
        const headline = extractedArticle && extractedArticle.title;
        if (headline) {
          signals.push(`tiny body: ${extractedText.length} chars with a headline present`);
          confidence = Math.max(confidence, 0.4);
        }
      }
    } catch (_) { /* best-effort */ }

    return {
      paywalled:  confidence >= 0.5,
      confidence,
      signals
    };
  }
};
