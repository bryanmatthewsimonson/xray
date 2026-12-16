// Unit tests for src/reader/blossom-player.js timestamp seek parsing.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseSeekSecondsFromLink } from '../src/reader/blossom-player.js';

test('parseSeekSecondsFromLink parses query, hash, and [MM:SS] / [H:MM:SS] transcript timestamps', () => {
    assert.equal(parseSeekSecondsFromLink('https://www.youtube.com/watch?v=abc123DEF45&t=95s', '[01:35]'), 95);
    assert.equal(parseSeekSecondsFromLink('https://youtu.be/abc123DEF45?t=42', '0:42'), 42);
    assert.equal(parseSeekSecondsFromLink('https://example.com/ep.mp3#t=12.5', 'jump'), 12.5);
    assert.equal(parseSeekSecondsFromLink('https://example.com/post', '[02:15]'), 135);
    assert.equal(parseSeekSecondsFromLink('https://example.com/post', '[1:02:03]'), 3723);
    assert.equal(parseSeekSecondsFromLink('https://example.com/article', 'Read more'), null);
    assert.equal(parseSeekSecondsFromLink('', ''), null);
});
