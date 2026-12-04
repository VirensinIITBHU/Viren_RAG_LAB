/**
 * Tiny, XSS-safe DOM builder. Strings passed as children are always inserted
 * as text nodes, never parsed as HTML.
 *
 *   h("button", { class: "btn", onClick: fn, "aria-label": "Close" }, icon("x"))
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    applyProps(el, props);
    append(el, children);
    return el;
}

function applyProps(el, props) {
    if (!props) return;
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class" || key === "className") {
            el.className = Array.isArray(value) ? value.filter(Boolean).join(" ") : value;
        } else if (key === "dataset") {
            Object.assign(el.dataset, value);
        } else if (key === "style" && typeof value === "object") {
            for (const [prop, v] of Object.entries(value)) {
                if (prop.startsWith("--")) el.style.setProperty(prop, v);
                else el.style[prop] = v;
            }
        } else if (key === "text") {
            el.textContent = value;
        } else if (key.startsWith("on") && typeof value === "function") {
            el.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key in el && typeof value !== "string" && key !== "list") {
            el[key] = value;
        } else {
            el.setAttribute(key, value === true ? "" : String(value));
        }
    }
}

export function append(el, children) {
    for (const child of children.flat(Infinity)) {
        if (child === null || child === undefined || child === false) continue;
        el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
}

/** Replaces all children of `el`. */
export function render(el, ...children) {
    el.replaceChildren();
    return append(el, children);
}

/** Inline SVG icon from the sprite in index.html. */
export function icon(name, cls = "") {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", `icon ${cls}`.trim());
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#i-${name}`);
    svg.appendChild(use);
    return svg;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** Debounce helper. */
export function debounce(fn, wait = 150) {
    let t;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), wait);
    };
}

export function prefersReducedMotion() {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
