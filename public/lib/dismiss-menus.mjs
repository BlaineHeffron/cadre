// Open menus close on a press outside them or on Escape.
const OPEN_MENUS = 'details.more-menu[open], details.agents-filter-menu[open]';

export function dismissMenusOnOutsidePress(doc = document) {
  const close = (keep) => { for (const menu of doc.querySelectorAll(OPEN_MENUS)) if (!menu.contains(keep)) menu.open = false; };
  doc.addEventListener('pointerdown', (event) => close(event.target));
  doc.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(null); });
}
