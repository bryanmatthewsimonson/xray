// SponsorBlock read-only client — background service worker only (Slice J.5).
//
// Maintainer ruling OQ.3 (2026-12-15):
//   Query SponsorBlock's public read-only API first (privacy-preserving
//   4-hex SHA-256 prefix lookup), then fall back to TypeSafe Jev when no
//   segments are returned or SponsorBlock is unavailable. NEVER auto-submit
//   segments to SponsorBlock.
//
// Host pin contract (mirrors jev-config.js / direct-transcribe.js):
// `SPONSORBLOCK_ORIGIN` and `SPONSORBLOCK_API_BASE` are plain HTTPS string
// literals, never read from storage.

import { Crypto } from './crypto.js';

export const SPONSORBLOCK_ORIGIN = 'https://sponsor.ajay.app';
export const SPONSORBLOCK_API_BASE = 'https://sponsor.ajay.app/api';

export const SPONSORBLOCK_CATEGORIES = Object.freeze([
    'sponsor', 'selfpromo', 'interaction', 'intro', 'outro'
]);

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

/**
 * Compute the 4-hex-char SHA-256 prefix of a YouTube video ID for
 * SponsorBlock's k-anonymous `/api/skipSegments/<prefix>` endpoint.
 */
export async function videoIdHashPrefix(videoId) {
    const id = String(videoId || '').trim();
    if (!VIDEO_ID_RE.test(id)) return null;
    const hash = await Crypto.sha256(id);
    return hash.slice(0, 4);
}

/**
 * Query SponsorBlock for existing community-vetted segments on a YouTube video.
 * Always fails soft (`segments: []`) so callers cleanly fall back to Jev.
 *
 * @param {string} videoId
 * @param {object} [opts]
 * @returns {Promise<{available: boolean, segments: Array<{startSec:number, endSec:number, category:string, source:'sponsorblock', confidence:null}>}>}
 */
export async function fetchSponsorBlockSegments(videoId, {
    categories = SPONSORBLOCK_CATEGORIES,
    timeoutMs = 8000,
    fetchFn = fetch
} = {}) {
    const id = String(videoId || '').trim();
    const prefix = await videoIdHashPrefix(id);
    if (!prefix) return { available: false, segments: [] };

    const cats = Array.isArray(categories) && categories.length
        ? categories : SPONSORBLOCK_CATEGORIES;
    const url = `${SPONSORBLOCK_API_BASE}/skipSegments/${prefix}?categories=${encodeURIComponent(JSON.stringify(cats))}`;

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;

    try {
        const resp = await fetchFn(url, {
            method: 'GET',
            credentials: 'omit',
            ...(controller ? { signal: controller.signal } : {})
        });
        if (timer) clearTimeout(timer);

        // 404 is SponsorBlock's normal response when no segments exist for this prefix.
        if (resp.status === 404) return { available: true, segments: [] };
        if (!resp.ok) return { available: false, segments: [] };

        let rows;
        try { rows = await resp.json(); }
        catch (_) { return { available: false, segments: [] }; }

        if (!Array.isArray(rows)) return { available: true, segments: [] };
        const match = rows.find((r) => r && r.videoID === id && Array.isArray(r.segments));
        if (!match) return { available: true, segments: [] };

        const segments = [];
        for (const seg of match.segments) {
            if (!seg || !Array.isArray(seg.segment) || seg.segment.length < 2) continue;
            const startSec = Number(seg.segment[0]);
            const endSec = Number(seg.segment[1]);
            if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
            segments.push({
                startSec: Math.max(0, Math.round(startSec * 10) / 10),
                endSec: Math.max(0, Math.round(endSec * 10) / 10),
                category: String(seg.category || 'sponsor'),
                source: 'sponsorblock',
                confidence: null
            });
        }
        segments.sort((a, b) => a.startSec - b.startSec);
        return { available: true, segments };
    } catch (_) {
        if (timer) clearTimeout(timer);
        return { available: false, segments: [] };
    }
}
