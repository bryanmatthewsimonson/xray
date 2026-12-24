export function el(tag, style, text) {
    const element = document.createElement(tag);
    if (style) element.className = style;
    if (text != null) element.append(String(text));
    return element;
}

export function svgEl(tag, attributes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
}

export function shortKey(key) {
    return key.slice(0, 8) + '…' + key.slice(-5);
}

export function action(label, handler, style = '') {
    const node = el('button', style, label);
    node.type = 'button';
    node.onclick = handler;
    return node;
}

export function dialog(title) {
    const host = document.getElementById('library-dialog');
    host.classList.remove('comparison', 'wide-compare');
    const head = el('header');
    const heading = el('h2', '', title);
    heading.id = 'dialog-title';
    head.append(heading, action('Close', () => host.close()));
    host.replaceChildren(head);
    host.showModal();
    return host;
}
