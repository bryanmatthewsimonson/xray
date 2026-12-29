export function chooseLink(fields, hits) {
    return new Promise(resolve => {
        const dialog = document.createElement('dialog');
        dialog.setAttribute('aria-label', 'Related claims in other sources');
        dialog.style.cssText = 'max-width:min(36rem,85vw);max-height:80vh;border:1px solid #888;border-radius:10px;padding:20px;overflow:auto';
        function put(tag, text) {
            const el = document.createElement(tag);
            if (tag === 'button') {
                el.type = 'button';
                el.style.cssText = 'cursor:pointer;padding:6px 12px;margin:0 8px 4px 0';
            }
            el.textContent = text;
            el.style.overflowWrap = 'anywhere';
            dialog.append(el);
            return el;
        }
        put('h3', 'Related claims in other sources');
        put('p', fields.text);
        put('p', 'Keep this claim with its own source. Optionally save one relationship for later review.');
        const skip = put('button', 'Save without linking');
        skip.autofocus = true;
        skip.onclick = () => dialog.close();
        let choice;
        for (const hit of hits) {
            const { item, entry, byline } = hit;
            put('hr', '');
            put('strong', byline ? 'Circle · ' + byline : 'Local claim');
            put('p', entry.url);
            put('p', item.text);
            put('p', hit.reason.map(r => r.startsWith('About ') ? 'Shared entity' : r).join(' · '));
            for (const [value, label] of [['duplicates', 'Same assertion'], ['contradicts', 'Contradicts']]) {
                put('button', label).onclick = () => {
                    choice = { relationship: value, target_claim_id: item.claimId };
                    dialog.close();
                };
            }
        }
        dialog.onclose = () => { dialog.remove(); resolve(choice); };
        document.body.append(dialog);
        dialog.showModal();
    });
}
