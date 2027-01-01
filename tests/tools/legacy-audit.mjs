// Reproduce the historical signed fixture only. No production writer.
import { createHash } from 'node:crypto';

export function historicalDispute(input, createdAt) {
    const { targetCoord, targetKind, articleHash, contested, evidence, auditor, disputeSummary } = input;
    const suffix = createHash('sha256').update(targetCoord).digest('hex').slice(0, 16);
    return {
        kind: 30061, created_at: createdAt, content: disputeSummary,
        tags: [
            ['d', 'dispute:' + suffix], ['a', targetCoord, '', 'target'],
            ['target-kind', targetKind], ['x', articleHash], ['status', 'open'],
            ...contested.map(value => ['contested', value]),
            ...evidence.map(e => ['evidence', e.kind, e.value, e.description]),
            ['auditor', auditor.kind, auditor.id], ['p', auditor.id, '', 'auditor'], ['client', 'xray']
        ]
    };
}
