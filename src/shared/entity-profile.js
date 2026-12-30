// Optional description on a researcher-signed kind 30071. The text
// identifies the maintainer and describes the local subject and aliases.
// The publication planner hashes the complete record for each author.
export function buildProfileAbout(dossier, { maintainerNpub = null } = {}) {
    const lines = [];
    if (maintainerNpub) {
        lines.push(`An X-Ray subject record maintained by ${maintainerNpub}`
            + ' — a research dossier about this subject, not the subject posting.');
    }
    const typeLine = `${dossier.subject.type} entity.`
        + (dossier.subject.description ? ` ${dossier.subject.description}` : '');
    lines.push(typeLine);

    const aliases = (dossier.identity.family || [])
        .filter((m) => m.relation === 'alias')
        .map((m) => m.name);
    if (aliases.length > 0) lines.push(`Also mentioned as: ${aliases.join(', ')}.`);

    return lines.join('\n');
}
