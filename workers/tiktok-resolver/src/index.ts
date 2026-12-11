import { resolveTikTokUrl, debugResolveTikTok } from './resolver';
import { resolveFacebookUrl, parseFacebookHtml, pickBestVideoUrl, regionScore, normalizeFacebookUrl } from './resolver-facebook';
import { renderSetupPage, renderCodePromptPage } from './setup-page';
import { generateShortcutXml } from './shortcut-builder';

interface FeedItem {
  id: string;
  title: string;
  source: string;
  sourceUrl: string;
  videoUrl: string;
  thumbnailUrl: string;
  duration: number;
  resolvedAt?: string;
}

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  FEED_ITEMS: KVNamespaceLike;
  FALLBACK_RESOLVER_URL?: string;
  FALLBACK_API_KEY?: string;
}

const FEED_TTL = 48 * 60 * 60;
const CACHE_TTL = 60 * 60;
const MAX_ITEMS = 50;
const MAX_SUGGESTIONS = 10;
const SUGGEST_COUNT = 3;
const WORKER_URL = 'https://shortvideo-feed.dvt-kisu.workers.dev';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type',
    },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function isValidCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z0-9]{4,12}$/.test(value);
}

function isValidUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isValidTikTokUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^https?:\/\/(?:www\.|vm\.|m\.|vt\.)?tiktok\.com\//i.test(value.trim());
}

function isValidFacebookUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^https?:\/\/(?:www\.|m\.|fb\.)?facebook\.com\/(?:reel\/|share\/)/i.test(value.trim()) ||
    /^https?:\/\/fb\.watch\//i.test(value.trim());
}



function feedKey(code: string): string {
  return `feed:${code}`;
}

function suggestKey(code: string): string {
  return `suggest:${code}`;
}

function cacheKey(url: string): string {
  // v2: bust entries cached before region-aware URL picking shipped
  return `cache:v2:${url.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 100)}`;
}

function generateId(sourceUrl: string): string {
  const m = sourceUrl.match(/\/reel\/(\d+)/);
  if (m) return `fb_${m[1]}`;
  const s = sourceUrl.match(/\/share\/[a-z]\/([^/?]+)/);
  if (s) return `fb_${s[1]}`;
  const t = sourceUrl.match(/\/video\/(\d{9,19})/);
  if (t) return `tk_${t[1]}`;
  return `v_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function generateSuggestions(url: string): string[] {
  const results: string[] = [];
  const m = url.match(/(\/reel\/)(\d+)(.*)/);
  if (!m) return results;

  const prefix = m[1];
  const numStr = m[2];
  const suffix = m[3] || '';
  const num = BigInt(numStr);
  const len = numStr.length;

  const offsets = [3, 7, 13];
  for (const offset of offsets) {
    const candidate = num + BigInt(offset);
    const padded = candidate.toString().padStart(len, '0');
    if (padded.length <= len) {
      const newUrl = url.slice(0, url.indexOf(prefix) + prefix.length) + padded + suffix;
      if (newUrl !== url) results.push(newUrl);
    }
  }
  return results;
}

async function readSuggestions(env: Env, code: string): Promise<FeedItem[]> {
  const raw = await env.FEED_ITEMS.get(suggestKey(code));
  if (!raw) return [];
  try {
    return JSON.parse(raw) as FeedItem[];
  } catch {
    return [];
  }
}

async function writeSuggestions(env: Env, code: string, items: FeedItem[]): Promise<void> {
  await env.FEED_ITEMS.put(suggestKey(code), JSON.stringify(items), { expirationTtl: FEED_TTL });
}

async function readFeed(env: Env, code: string): Promise<FeedItem[]> {
  const raw = await env.FEED_ITEMS.get(feedKey(code));
  if (!raw) return [];
  try {
    return JSON.parse(raw) as FeedItem[];
  } catch {
    return [];
  }
}

async function writeFeed(env: Env, code: string, items: FeedItem[]): Promise<void> {
  await env.FEED_ITEMS.put(feedKey(code), JSON.stringify(items), { expirationTtl: FEED_TTL });
}

function deduplicate(items: FeedItem[]): FeedItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.sourceUrl)) return false;
    seen.add(item.sourceUrl);
    return true;
  });
}

async function callFallbackResolver(env: Env, url: string): Promise<{ videoUrl: string; title: string; thumbnailUrl: string | null } | null> {
  const baseUrl = env.FALLBACK_RESOLVER_URL;
  if (!baseUrl) return null;
  const normalizedUrl = normalizeFacebookUrl(url);

  const cache = cacheKey(normalizedUrl);
  const cached = await env.FEED_ITEMS.get(cache);
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as { videoUrl?: unknown; title?: unknown; thumbnailUrl?: unknown };
      if (isValidUrl(parsed.videoUrl)) {
        return {
          videoUrl: parsed.videoUrl,
          title: typeof parsed.title === 'string' ? parsed.title : 'Video',
          thumbnailUrl: typeof parsed.thumbnailUrl === 'string' ? parsed.thumbnailUrl : null,
        };
      }
    } catch { /* ignore */ }
  }

  const headers: Record<string, string> = {};
  if (env.FALLBACK_API_KEY) {
    headers['X-API-Key'] = env.FALLBACK_API_KEY;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(`${baseUrl}/resolve?url=${encodeURIComponent(normalizedUrl)}`, { headers, signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json() as { ok: boolean; resolved?: { videoUrl: string; title: string; thumbnailUrl?: string | null } };
    if (!data.ok || !isValidUrl(data.resolved?.videoUrl)) return null;

    const result = { videoUrl: data.resolved.videoUrl, title: data.resolved.title || 'Video', thumbnailUrl: data.resolved.thumbnailUrl || null };
    await env.FEED_ITEMS.put(cache, JSON.stringify(result), { expirationTtl: CACHE_TTL });
    return result;
  } catch (e) {
    console.error('[fallback] error:', e instanceof Error ? e.message : String(e));
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function handleSetup(url: URL): Promise<Response> {
  const code = url.searchParams.get('code');
  if (!isValidCode(code)) return html(renderCodePromptPage(WORKER_URL), 400);
  return html(renderSetupPage(code, WORKER_URL));
}

async function handleSubmit(request: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  if (!isValidCode(code)) {
    return json({ error: 'Missing or invalid code' }, 400);
  }

  const directVideoUrl = typeof body.videoUrl === 'string' ? body.videoUrl.trim() : '';
  let platformUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (platformUrl) platformUrl = normalizeFacebookUrl(platformUrl);

  if (!directVideoUrl && !platformUrl) {
    return json({ error: 'Provide "videoUrl" (direct) or "url" (platform)' }, 400);
  }

  let feedItem: FeedItem;

  if (directVideoUrl) {
    if (!isValidUrl(directVideoUrl)) {
      return json({ error: 'Invalid videoUrl' }, 400);
    }
    feedItem = {
      id: generateId(directVideoUrl),
      title: typeof body.title === 'string' ? body.title.slice(0, 200) : 'Direct video',
      source: typeof body.source === 'string' ? body.source : 'direct',
      sourceUrl: typeof body.sourceUrl === 'string' ? body.sourceUrl : directVideoUrl,
      videoUrl: directVideoUrl,
      thumbnailUrl: typeof body.thumbnailUrl === 'string' && isValidUrl(body.thumbnailUrl) ? body.thumbnailUrl : '',
      duration: typeof body.duration === 'number' ? body.duration : 0,
    };
  } else if (isValidTikTokUrl(platformUrl)) {
    const resolved = await resolveTikTokUrl(platformUrl);
    if (!resolved) {
      return json({ error: 'Could not resolve this TikTok URL' }, 422);
    }
    feedItem = {
      id: generateId(platformUrl),
      title: resolved.title,
      source: 'TikTok',
      sourceUrl: platformUrl,
      videoUrl: resolved.videoUrl,
      thumbnailUrl: resolved.thumbnailUrl || '',
      duration: 0,
    };
  } else if (isValidFacebookUrl(platformUrl)) {
    const hasFallbackResolver = !!env.FALLBACK_RESOLVER_URL;
    const fallbackResolved = hasFallbackResolver ? await callFallbackResolver(env, platformUrl) : null;
    let fbTitle = 'Facebook Reel';
    let fbVideoUrl: string = platformUrl;
    let fbThumbnailUrl = '';
    let resolvedAt: string | undefined;

    if (fallbackResolved) {
      fbVideoUrl = fallbackResolved.videoUrl;
      fbTitle = fallbackResolved.title || 'Facebook Reel';
      fbThumbnailUrl = fallbackResolved.thumbnailUrl || '';
      resolvedAt = new Date().toISOString();
    }

    try {
      const resolved = await resolveFacebookUrl(platformUrl);
      if (resolved) {
        // Worker runs on Cloudflare edge near the user (VN/SG), so its scraped
        // URL is often Asia-region while the US backend returns den-2.
        // Pick the best region instead of preferring the fallback blindly.
        const best = pickBestVideoUrl([resolved.videoUrl, fallbackResolved?.videoUrl]);
        if (best && best !== platformUrl) {
          fbVideoUrl = best;
          resolvedAt = new Date().toISOString();
        }
        if (resolved.title) fbTitle = resolved.title;
        if (resolved.thumbnailUrl) fbThumbnailUrl = resolved.thumbnailUrl;
      }
    } catch {}

    feedItem = {
      id: generateId(platformUrl),
      title: fbTitle,
      source: 'Facebook',
      sourceUrl: platformUrl,
      videoUrl: fbVideoUrl,
      thumbnailUrl: fbThumbnailUrl,
      duration: 0,
      ...(resolvedAt ? { resolvedAt } : {}),
    };
  } else {
    return json({ error: 'Invalid or unsupported URL' }, 400);
  }

  const items = await readFeed(env, code);
  items.unshift(feedItem);
  await writeFeed(env, code, deduplicate(items).slice(0, MAX_ITEMS));

  if (isValidFacebookUrl(platformUrl) && platformUrl.includes('/reel/')) {
    const suggestions = generateSuggestions(platformUrl);
    if (suggestions.length > 0) {
      const existing = await readSuggestions(env, code);
      const newItems: FeedItem[] = suggestions.map((sUrl) => ({
        id: generateId(sUrl),
        title: 'Suggested Reel',
        source: 'Facebook',
        sourceUrl: sUrl,
        videoUrl: sUrl,
        thumbnailUrl: '',
        duration: 0,
      }));
      const merged = deduplicate([...newItems, ...existing]).slice(0, MAX_SUGGESTIONS);
      await writeSuggestions(env, code, merged);
    }
  }

  return json({ ok: true, item: feedItem });
}

async function handleSubmitHtml(request: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  if (!isValidCode(code)) {
    return json({ error: 'Missing or invalid code' }, 400);
  }

  const htmlContent = typeof body.html === 'string' ? body.html : '';
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  const cleanUrlMatch = rawUrl.match(/https?:\/\/[^\s"'<>]+/);
  let platformUrl = cleanUrlMatch ? cleanUrlMatch[0] : rawUrl;
  if (platformUrl) platformUrl = normalizeFacebookUrl(platformUrl);

  if (!htmlContent && !platformUrl) {
    return json({ error: 'Missing "html" or "url" field' }, 400);
  }

  let resolved = htmlContent ? parseFacebookHtml(htmlContent, platformUrl) : null;
  const htmlVideoUrl = resolved?.videoUrl || null;
  let pickedFrom: string | null = htmlVideoUrl && regionScore(htmlVideoUrl) >= 100 ? 'html' : null;

  if (platformUrl && isValidUrl(platformUrl) && !pickedFrom) {
    // iPhone HTML yielded no Asia-region URL. Share links (/share/r/...) usually
    // come back as redirect shells without og:video, so follow redirects to the
    // canonical reel URL on Cloudflare edge (near VN) and scrape it, plus ask
    // the US backend in parallel. Keep whichever source has the best region.
    let canonicalParsed = null;
    try {
      const res = await fetch(platformUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1',
        },
        redirect: 'follow',
      });
      if (res.ok) {
        const finalUrl = res.url && res.url !== platformUrl ? res.url : platformUrl;
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('html')) {
          canonicalParsed = parseFacebookHtml(await res.text(), finalUrl);
        }
      }
    } catch {}
    const fallback = await callFallbackResolver(env, platformUrl).catch(() => null);
    const best = pickBestVideoUrl([resolved?.videoUrl, canonicalParsed?.videoUrl, fallback?.videoUrl]);
    if (best) {
      pickedFrom = best === canonicalParsed?.videoUrl ? 'canonical' : best === fallback?.videoUrl ? 'fallback' : 'html';
      resolved = {
        videoUrl: best,
        title: resolved?.title || canonicalParsed?.title || fallback?.title || 'Facebook Video',
        thumbnailUrl: resolved?.thumbnailUrl || canonicalParsed?.thumbnailUrl || fallback?.thumbnailUrl || null,
        author: 'Facebook',
        videoId: resolved?.videoId || canonicalParsed?.videoId || '',
      };
    }
  }

  if (!resolved || !resolved.videoUrl) {
    return json({
      error: 'Could not extract video from HTML or URL',
      htmlLen: htmlContent.length,
      htmlHasOgVideo: /og:video/i.test(htmlContent),
      platformUrl,
      hint: 'Neu htmlLen ~5000 va khong co og:video: action GET chua gui User-Agent hoac tai nham URL (khong phai trang reel). Neu htmlLen = 0: truong html gui len rong.',
    }, 422);
  }

  const feedItem: FeedItem = {
    id: generateId(platformUrl || resolved.videoUrl),
    title: resolved.title,
    source: 'Facebook',
    sourceUrl: platformUrl || resolved.videoUrl,
    videoUrl: resolved.videoUrl,
    thumbnailUrl: resolved.thumbnailUrl || '',
    duration: 0,
    resolvedAt: new Date().toISOString(),
  };

  const items = await readFeed(env, code);
  items.unshift(feedItem);
  await writeFeed(env, code, deduplicate(items).slice(0, MAX_ITEMS));

  try {
    await env.FEED_ITEMS.put('debug:last-submit-html', JSON.stringify({
      at: new Date().toISOString(),
      platformUrl: (platformUrl || '').slice(0, 120),
      htmlLen: htmlContent.length,
      htmlHasOgVideo: /og:video/i.test(htmlContent),
      pickedFrom,
      finalHost: (() => { try { return new URL(resolved.videoUrl).hostname; } catch { return ''; } })(),
    }));
  } catch {}

  const response: Record<string, unknown> = { ok: true, item: feedItem, pickedFrom, htmlLen: htmlContent.length };
  try {
    const host = new URL(resolved.videoUrl).hostname;
    response.ketluan = regionScore(resolved.videoUrl) >= 100
      ? `LINK VN (${host}) - nguon ${pickedFrom}`
      : `LINK MY (${host}) - html thieu og:video, them User-Agent vao action tai trang FB`;
  } catch {}
  if (htmlContent && pickedFrom !== 'html') {
    response.warning = 'Submitted HTML had no Asia-region og:video (likely fetched without a browser User-Agent). Re-download the shortcut from the setup page so the fetch carries an iPhone Safari UA.';
  }
  return json(response);
}

async function handleFeed(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (!isValidCode(code)) return json({ error: 'Missing or invalid code' }, 400);

  const items = await readFeed(env, code);
  return json({ items });
}

async function handleDeleteFeed(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (!isValidCode(code)) return json({ error: 'Missing or invalid code' }, 400);

  await env.FEED_ITEMS.delete(feedKey(code));
  return json({ ok: true });
}

async function handleResolve(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const rawUrl = url.searchParams.get('url');
  if (!rawUrl || !isValidUrl(rawUrl)) {
    return json({ error: 'Missing or invalid ?url parameter' }, 400);
  }

  const trimmed = normalizeFacebookUrl(rawUrl.trim());
  if (isValidTikTokUrl(trimmed)) {
    const resolved = await resolveTikTokUrl(trimmed);
    if (!resolved) return json({ error: 'Could not resolve TikTok URL' }, 422);
    return json({ ok: true, resolved });
  }

  if (isValidFacebookUrl(trimmed)) {
    return json({ ok: true, resolved: { url: trimmed, needsExternal: true, hint: 'Resolve via yt-dlp server directly' } });
  }

  return json({ ok: true, resolved: { videoUrl: trimmed, title: 'Direct URL', thumbnailUrl: null, author: '', videoId: '' } });
}

async function handleResolveDebug(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const rawUrl = url.searchParams.get('url');
  if (!rawUrl || !isValidUrl(rawUrl)) {
    return json({ error: 'Missing or invalid ?url parameter' }, 400);
  }
  const result = await debugResolveTikTok(rawUrl.trim());
  return json({ ok: true, debug: result });
}

async function handleProxy(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const rawTarget = url.searchParams.get('url');
  if (!rawTarget || !isValidUrl(rawTarget)) {
    return json({ error: 'Missing or invalid ?url parameter' }, 400);
  }
  const targetUrl = normalizeFacebookUrl(rawTarget.trim());

  if (isValidFacebookUrl(targetUrl)) {
    const resolved = await callFallbackResolver(env, targetUrl);
    if (resolved && resolved.videoUrl && isValidUrl(resolved.videoUrl)) {
      return new Response(null, {
        status: 302,
        headers: {
          'Location': resolved.videoUrl,
          'access-control-allow-origin': '*',
        },
      });
    }
  }

  try {
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
    };

    if (/facebook\.com|fbcdn\.net/.test(targetUrl)) {
      headers['Referer'] = 'https://www.facebook.com/';
      headers['Origin'] = 'https://www.facebook.com';
    }

    let cookies = '';
    if (/tiktok\.com/.test(targetUrl)) {
      headers['Referer'] = 'https://www.tiktok.com/';
      headers['Origin'] = 'https://www.tiktok.com';
      try {
        const pageRes = await fetch('https://www.tiktok.com/', {
          headers: { 'User-Agent': headers['User-Agent'] },
        });
        const setCookie = pageRes.headers.get('set-cookie');
        if (setCookie) cookies = setCookie.split(';')[0];
      } catch { /* ignore */ }
    }

    if (cookies) headers['Cookie'] = cookies;

    const res = await fetch(targetUrl, { headers });
    if (!res.ok) return json({ error: 'Proxy fetch failed', status: res.status }, 502);

    const proxyHeaders = new Headers(res.headers);
    proxyHeaders.set('access-control-allow-origin', '*');
    proxyHeaders.set('access-control-allow-methods', 'GET,OPTIONS');
    proxyHeaders.set('access-control-allow-headers', '*');

    return new Response(res.body, {
      status: res.status,
      headers: proxyHeaders,
    });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

async function handleStream(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const rawUrl = url.searchParams.get('url');
  if (!rawUrl || !isValidUrl(rawUrl)) {
    return json({ error: 'Missing or invalid ?url parameter' }, 400);
  }

  const resolved = await resolveTikTokUrl(rawUrl.trim());
  if (!resolved || !resolved.videoUrl) {
    return json({ error: 'Could not resolve TikTok URL' }, 422);
  }

  try {
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Referer': 'https://www.tiktok.com/',
      'Origin': 'https://www.tiktok.com',
      'Accept': '*/*',
    };

    const res = await fetch(resolved.videoUrl, { headers });
    if (!res.ok) {
      return json({ error: 'CDN fetch failed', status: res.status }, 502);
    }

    const proxyHeaders = new Headers();
    const ct = res.headers.get('Content-Type');
    if (ct) proxyHeaders.set('Content-Type', ct);
    const cl = res.headers.get('Content-Length');
    if (cl) proxyHeaders.set('Content-Length', cl);
    const cr = res.headers.get('Content-Range');
    if (cr) proxyHeaders.set('Content-Range', cr);
    proxyHeaders.set('Accept-Ranges', 'bytes');
    proxyHeaders.set('access-control-allow-origin', '*');

    return new Response(res.body, {
      status: res.status,
      headers: proxyHeaders,
    });
  } catch (e) {
    return json({ error: 'Stream failed: ' + String(e) }, 502);
  }
}

async function handleSuggestions(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (!isValidCode(code)) return json({ error: 'Missing or invalid code' }, 400);
  const items = await readSuggestions(env, code);
  return json({ items });
}

async function handleDeleteSuggestions(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (!isValidCode(code)) return json({ error: 'Missing or invalid code' }, 400);
  await env.FEED_ITEMS.delete(suggestKey(code));
  return json({ ok: true });
}

function handleAppVersion(): Response {
  return json({
    ok: true,
    webVersion: '1.2.29',
    webBundleUrl: 'https://cdn.jsdelivr.net/npm/shortvideo-tv@1.2.29/dist/inject.js',
    webBundleFallbackUrl: 'https://raw.githubusercontent.com/thichcode/tizenbrew-kit/main/packages/templates/fb-reels-tv/dist/inject.js',
    apkVersion: '1.2.29',
    apkVersionCode: 29,
    apkUrl: 'https://github.com/thichcode/tizenbrew-kit/releases/latest/download/ShortVideoTV.apk',
    changelog: 'Chuyển sang resolver mới, tối ưu luồng phát và sửa link Reels Facebook',
  });
}

async function handleWebInject(env: Env): Promise<Response> {
  try {
    const res = await fetch('https://cdn.jsdelivr.net/npm/shortvideo-tv@1.2.29/dist/inject.js');
    if (res.ok) {
      const text = await res.text();
      return new Response(text, {
        status: 200,
        headers: {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'public, max-age=3600',
          'access-control-allow-origin': '*',
        },
      });
    }
  } catch {}
  return json({ error: 'Bundle not available' }, 502);
}

function handleDownloadShortcut(url: URL): Response {
  const code = url.searchParams.get('code') || 'TVWLQISO';
  const xml = generateShortcutXml(code, WORKER_URL);
  return new Response(xml, {
    status: 200,
    headers: {
      'content-type': 'application/x-ios-shortcut; charset=utf-8',
      'content-disposition': `attachment; filename="GuiLenTV_${code}.shortcut"`,
      'access-control-allow-origin': '*',
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (request.method === 'OPTIONS') return json({ ok: true });

      const url = new URL(request.url);

      const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';

      if (isGetOrHead && url.pathname === '/setup') return handleSetup(url);
      if (isGetOrHead && (url.pathname === '/shortcut' || url.pathname === '/download-shortcut')) {
        return handleDownloadShortcut(url);
      }
      if (isGetOrHead && (url.pathname === '/api/app-version' || url.pathname === '/app-version')) {
        return handleAppVersion();
      }
      if (isGetOrHead && url.pathname === '/web/inject.js') {
        return handleWebInject(env);
      }
      if (request.method === 'POST' && url.pathname === '/submit') return handleSubmit(request, env);
      if (request.method === 'POST' && url.pathname === '/submit-html') return handleSubmitHtml(request, env);
      if (isGetOrHead && url.pathname === '/feed') return handleFeed(request, env);
      if (request.method === 'DELETE' && url.pathname === '/feed') return handleDeleteFeed(request, env);
      if (isGetOrHead && url.pathname === '/suggestions') return handleSuggestions(request, env);
      if (request.method === 'DELETE' && url.pathname === '/suggestions') return handleDeleteSuggestions(request, env);
      if (isGetOrHead && url.pathname === '/resolve') return handleResolve(request, env);
      if (isGetOrHead && url.pathname === '/resolve-debug') return handleResolveDebug(request);
      if (isGetOrHead && url.pathname === '/proxy') return handleProxy(request, env);
      if (isGetOrHead && url.pathname === '/stream') return handleStream(request);
      if (isGetOrHead && url.pathname === '/debug-last') {
        const last = await env.FEED_ITEMS.get('debug:last-submit-html');
        return json({ ok: true, last: last ? JSON.parse(last) : null });
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json({ error: msg }, 500);
    }
  },
};
