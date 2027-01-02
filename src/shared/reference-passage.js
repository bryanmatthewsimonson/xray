// A search key may have different typography. Save only the capture's
// own characters. A repeated source passage needs an explicit occurrence.
import { normalizeWithMap } from './quote-grounding.js';

export const MAX_REFERENCE_QUOTE = 4000;

export function indexPassages(body) {
    let index;
    return query => {
        const needle = normalizeWithMap(query).norm;
        if (!needle) return [];
        index ||= normalizeWithMap(body);
        const { norm, rawStart, rawEnd } = index;
        const hits = [];
        let pos = norm.indexOf(needle);
        while (pos !== -1) {
            hits.push({ start: rawStart[pos], end: rawEnd[pos + needle.length - 1] });
            pos = norm.indexOf(needle, pos + 1);
        }
        return hits;
    };
}

export function resolvePassage(body, input, { start, citing = false } = {}) {
    const text = input.trim();
    if (!text) return { exact: '' };
    if (text.length > MAX_REFERENCE_QUOTE) throw new Error('Select up to 4,000 characters.');
    if (Number.isSafeInteger(start) && start >= 0 && body.startsWith(text, start)) {
        return { exact: text, start };
    }
    const offset = body.indexOf(text);
    if (offset >= 0 && (citing || offset === body.lastIndexOf(text))) return { exact: text };
    const hits = indexPassages(body)(text);
    if (!hits.length) throw new Error('These words were not found in the saved text. Use Find in text to select them.');
    if (!citing && hits.length > 1) throw new Error('This passage occurs more than once. Use Find in text to choose the occurrence.');
    const exact = body.slice(hits[0].start, hits[0].end);
    if (exact.length > MAX_REFERENCE_QUOTE) throw new Error('Select up to 4,000 characters.');
    return { exact };
}

// Keep the complete source in text nodes, including the Markdown behind
// a timestamp. Range.toString() and the find offsets still index the
// archive exactly. Only the human-facing transcript hides URL noise.
function transcriptParts(body) {
    const parts = [];
    for (const match of body.matchAll(/^\[\x60(\d+:\d\d(?::\d\d)?)\x60\]\([^\n)]*\)(?: \*\*([^*\n]+)\*\*)?/gm)) {
        const [, time, speaker] = match;
        const end = match.index + match[0].length;
        const timeEnd = match.index + 2 + time.length;
        parts.push([match.index, match.index + 2, 'hidden'], [match.index + 2, timeEnd, 'time']);
        if (speaker) {
            const start = end - 2 - speaker.length;
            parts.push([timeEnd, start, 'hidden'], [start, end - 2, 'strong'], [end - 2, end, 'hidden']);
        } else parts.push([timeEnd, end, 'hidden']);
    }
    return parts;
}

// Open one saved text at a time. A user can take a search hit as-is,
// extend it by dragging over the surrounding text, or just browse.
export function passagePicker({ doc, node, button, title, body, initial, start, suggestion, onPick, onCancel }) {
    const panel = node('div', '', 'passage-picker');
    const controls = node('div', '', 'line');
    const query = node('input');
    query.type = 'search';
    query.placeholder = 'Find words or a timestamp';
    query.setAttribute('aria-label', 'Find in saved text');
    query.value = initial;
    const count = node('small');
    count.setAttribute('role', 'status');
    const reader = node('div', '', 'passage-body');
    reader.setAttribute('aria-label', 'Saved text');
    reader.tabIndex = 0;
    const search = indexPassages(body);
    const parts = transcriptParts(body);
    if (!initial && suggestion && search(suggestion).length) query.value = suggestion;
    let hits = [], position = 0;
    const prev = button('Previous', () => move(-1));
    const next = button('Next', () => move(1));
    controls.append(query, count, prev, next);
    const hint = node('small', 'Drag across the text to select a passage, or use the highlighted match.');
    const use = button('Use selected words', () => {
        const selection = doc.getSelection();
        let hit = hits[position];
        if (selection?.rangeCount && !selection.isCollapsed && reader.contains(selection.anchorNode)
            && reader.contains(selection.focusNode)) {
            const range = selection.getRangeAt(0);
            const before = range.cloneRange();
            before.selectNodeContents(reader);
            before.setEnd(range.startContainer, range.startOffset);
            const offset = before.toString().length;
            hit = { start: offset, end: offset + range.toString().length };
        }
        const raw = hit ? body.slice(hit.start, hit.end) : '';
        const text = raw.trim();
        if (!text || text.length > MAX_REFERENCE_QUOTE) {
            hint.textContent = 'Select between 1 and 4,000 characters from the saved text.';
            return;
        }
        onPick(text, hit.start + raw.indexOf(text));
    }, 'primary');
    use.onmousedown = e => e.preventDefault();
    const actions = node('div', '', 'line');
    actions.append(button('Back', onCancel), use);
    panel.append(node('h3', title), controls, reader, hint, actions);

    function render() {
        prev.disabled = next.disabled = hits.length < 2;
        const hit = hits[position];
        count.textContent = hit ? (position + 1) + ' of ' + hits.length : (query.value ? 'No matches' : '');
        if (!body) {
            reader.textContent = 'This capture has no saved text.';
            use.disabled = true;
            return;
        }
        const fragment = doc.createDocumentFragment();
        let pos = 0;
        function append(end) {
            if (hit && pos <= hit.start && hit.end <= end) {
                fragment.append(body.slice(pos, hit.start), node('mark', body.slice(hit.start, hit.end)));
                pos = hit.end;
            }
            if (end > pos) fragment.append(body.slice(pos, end));
            pos = end;
        }
        for (const [begin, end, tag] of parts) {
            // Let the actual match show even when searching by video ID.
            if (hit && begin < hit.end && end > hit.start) continue;
            append(begin);
            const segment = node(tag === 'hidden' ? 'span' : tag, body.slice(begin, end));
            segment.hidden = tag === 'hidden';
            fragment.append(segment);
            pos = end;
        }
        append(body.length);
        reader.replaceChildren(fragment);
        const mark = reader.querySelector('mark');
        if (mark) reader.scrollTop = mark.offsetTop - reader.clientHeight / 3;
    }
    function move(delta) {
        if (!hits.length) return;
        position = (position + delta + hits.length) % hits.length;
        render();
    }
    function refresh(offset) {
        hits = search(query.value);
        position = Math.max(0, hits.findIndex(h => h.start === offset));
        render();
    }
    query.oninput = () => refresh();
    query.onkeydown = e => {
        if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            move(e.shiftKey ? -1 : 1);
        }
    };
    return { panel, focus() { refresh(start); query.focus(); query.select(); } };
}
