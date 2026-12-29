// src/lib/hosters/page-links.ts
import { Parser } from 'htmlparser2';

export interface PageLink {
    href?: string;
    id: string;
    className: string;
    text: string;
}

const HIDDEN = new Set(['noscript', 'template']);

/** The `a` tags of a hoster's download page, in page order, with their entities decoded. A link ends where the
 *  next one starts, as in a browser; what a browser doesn't show (noscript, template) isn't read. */
export function pageLinks(html: unknown): PageLink[] {
    const links: PageLink[] = [];
    let open: PageLink | null = null;
    let hidden = 0;
    const parser = new Parser({
        onopentag(name, attribs) {
            if (HIDDEN.has(name)) hidden++;
            if (name !== 'a' || hidden > 0) return;
            open = { href: attribs.href, id: attribs.id ?? '', className: attribs.class ?? '', text: '' };
            links.push(open);
        },
        ontext(text) { if (open && hidden === 0) open.text += text; },
        onclosetag(name) {
            if (HIDDEN.has(name)) hidden--;
            else if (name === 'a' && hidden === 0) open = null;
        },
    });
    parser.write(typeof html === 'string' ? html : '');
    parser.end();
    return links;
}
