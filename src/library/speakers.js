import { LocalKeyManager } from '../shared/local-key-manager.js';
import { timeFragmentSelector } from '../shared/diarized-transcript.js';

// A voice number has meaning only inside this particular transcript.
// Never pair the list of tagged people with voices by array position.
export function speakerNames(article, event, entities = {}) {
    const names = new Map();
    const tags = event?.tags || [];
    if (!article?.transcript_meta && !tags.some(t => t[0] === 'transcript_meta')) return null;
    const known = new Set(article?.transcript_meta?.speakers || []);
    const bind = (label, name) => {
        if (label && name && name !== label && !names.has(label) &&
            (known.has(label) || /^Speaker \d+$/.test(label))) names.set(label, name);
    };
    for (const ref of article?.entities || []) {
        if (ref?.entity_id) bind(ref.context, entities[ref.entity_id]?.name || ref.name);
    }
    const byKey = new Map();
    for (const e of Object.values(entities)) {
        const key = e.pubkey || e.subject_pubkey || e.foreign_pubkey || (e.keyName && LocalKeyManager.getKey(e.keyName)?.pubkey);
        if (key) byKey.set(key, e.name);
    }
    for (const tag of tags) {
        if (tag[0] === 'person' || tag[0] === 'org') bind(tag[2], tag[1]);
        if (tag[0] === 'p') bind(tag[3], byKey.get(tag[1]));
    }
    return names;
}

// Keep the original characters and offsets intact for quote matching.
// Only attach audio times if the entire sequence of rendered stamps
// agrees with the retained map, including repeated timestamps.
export function markTurns(body, names, timeMap) {
    const turns = new Map();
    if (!names) return turns;
    const stamped = [];
    for (const p of body.querySelectorAll('p')) {
        const first = p.firstElementChild;
        if (!first) continue;
        const stamp = first.matches('a,code') && first.textContent.trim().match(/^\d+(?::\d\d){1,2}$/);
        const label = stamp ? first.nextElementSibling : first;
        const turn = {};
        if (stamp) {
            turn.sec = stamp[0].split(':').reduce((s, n) => s * 60 + Number(n), 0);
            stamped.push(turn);
        }
        if (label?.matches('b,strong') && label.textContent.trim().endsWith(':')) {
            const voice = label.textContent.trim().slice(0, -1);
            if (names.has(voice) || /^Speaker \d+$/.test(voice) || stamp) {
                turn.speaker = names.get(voice) || voice;
                if (names.has(voice)) {
                    label.dataset.speaker = turn.speaker;
                    label.setAttribute('aria-label', turn.speaker + ', ' + voice);
                }
            }
        }
        if (stamp || turn.speaker) turns.set(p, turn);
    }
    if (Array.isArray(timeMap) && stamped.length === timeMap.length &&
        stamped.every((t, i) => t.sec === Math.floor(timeMap[i]?.startSec))) {
        stamped.forEach((turn, i) => { turn.time = timeMap[i]; });
    }
    return turns;
}

export function turnAt(range, turns) {
    if (!range) return {};
    const paragraph = node => (node.nodeType === 1 ? node : node.parentElement)?.closest('p');
    const start = paragraph(range.startContainer);
    if (!start || start !== paragraph(range.endContainer)) return {};
    const { speaker, time } = turns.get(start) || {};
    const timed = Number.isFinite(time?.startSec) && Number.isFinite(time?.endSec) &&
        time.startSec >= 0 && time.endSec > time.startSec;
    return { speaker, selector: timed && timeFragmentSelector(time.startSec, time.endSec) };
}
