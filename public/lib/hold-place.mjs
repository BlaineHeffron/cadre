// The lines of text under el, each with its box relative to el's top edge.
function textRows(el) {
  const rows = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    for (const { 0: text, index } of node.data.matchAll(/\S[^\n]*/g)) {
      rows.push({
        text,
        box() {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + text.length);
          const { top, bottom } = range.getBoundingClientRect();
          const origin = el.getBoundingClientRect().top;
          return { top: top - origin, bottom: bottom - origin };
        },
      });
    }
  }
  return rows;
}

// Offsets tried per update: each costs one pass over the text.
const MAX_SHIFTS = 20;

// The part of a pixel the browser rounded off el's last restored scrollTop, repaid by the next restore so
// that a long run of updates does not creep.
const rounded = new WeakMap();

// Call before el's content changes; the returned function, called after, scrolls the same text back to
// the same place. The old and new text are aligned at the offset where most lines agree, rarer
// ones counting for more, so lines may come or go at either end and repeated ones do not mislead. Text that is gone
// leaves the reader at the oldest lines there are.
export function holdPlace(el) {
  const before = textRows(el);
  const last = rounded.get(el);
  const owed = last?.scrollTop === el.scrollTop ? last.by : 0;
  const visible = [];
  for (const [index, row] of before.entries()) {
    const { top, bottom } = row.box();
    if (top === bottom || bottom <= 0) continue;
    if (top >= el.clientHeight && visible.length) break;
    visible.push({ index, top });
  }
  return () => {
    if (!visible.length) return;
    const after = textRows(el);
    const places = Map.groupBy(after.keys(), (index) => after[index].text);
    const agrees = (index, shift) => after[index + shift]?.text === before[index].text;
    // The rarest lines from the view down place the text best; a repeated one offers its nearest copies.
    const shifts = new Set();
    const candidates = before.map(({ text }, index) => ({ index, found: places.get(text) })).slice(visible[0].index)
      .filter(({ found }) => found).sort((a, b) => a.found.length - b.found.length);
    for (const { index, found } of candidates) {
      if (shifts.size >= MAX_SHIFTS) break;
      for (const shift of found.map((place) => place - index).sort((a, b) => Math.abs(a) - Math.abs(b)).slice(0, MAX_SHIFTS)) shifts.add(shift);
    }
    let best = { score: 0 };
    for (const shift of shifts) {
      const score = before.reduce((sum, _, index) => sum + (agrees(index, shift) ? 1 / places.get(before[index].text).length : 0), 0);
      if (score > best.score) best = { score, shift };
    }
    const kept = visible.find(({ index }) => agrees(index, best.shift)) ?? visible.find(({ index }) => after[index + best.shift]);
    if (!kept) {
      el.scrollTop = 0;
      return;
    }
    const target = el.scrollTop + after[kept.index + best.shift].box().top - kept.top - owed;
    el.scrollTop = target;
    const by = el.scrollTop - target;
    // A pixel or more is the end of the scroll range, not rounding.
    rounded.set(el, { scrollTop: el.scrollTop, by: Math.abs(by) < 1 ? by : 0 });
  };
}
