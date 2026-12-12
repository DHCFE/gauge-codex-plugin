export const $ = id => document.getElementById(id);
export const put = (id, text) => { $(id).textContent = text; };

// Preserve row identity, focus and scroll while refreshing telemetry.
export function reconcile(container, items, create, update) {
  const existing = new Map([...container.children].map(el => [el.dataset.id, el]));
  let cursor = container.firstElementChild;
  items.forEach((item, index) => {
    const key=String(item.id);
    let el = existing.get(key);
    if (!el) { el = create(item); el.dataset.id = key; }
    update(el, item, index);
    existing.delete(key);
    if (cursor !== el) container.insertBefore(el, cursor);
    else cursor = el.nextElementSibling;
  });
  for (const el of existing.values()) el.remove();
}
