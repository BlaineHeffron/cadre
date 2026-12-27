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

// Call before el's content changes; the returned function, called after, scrolls the same text back to
// the same place. The old and new text are aligned at the offset where most lines agree, so lines may
// come or go at either end, and repeated lines are not mistaken for one another.
export function holdPlace(el) {
  const before = textRows(el);
  const visible = [];
  for (const [index, row] of before.entries()) {
    const { top, bottom } = row.box();
    if (top === bottom || bottom <= 0) continue;
    if (top >= el.clientHeight) break;
    visible.push({ index, top });
  }
  return () => {
    const after = textRows(el);
    const places = Map.groupBy(after.keys(), (index) => after[index].text);
    const agrees = (index, shift) => after[index + shift]?.text === before[index].text;
    let best = { score: 0 };
    for (const shift of new Set(visible.flatMap(({ index }) => (places.get(before[index].text) || []).map((place) => place - index)))) {
      const score = before.reduce((sum, _, index) => sum + agrees(index, shift), 0);
      if (score > best.score) best = { score, shift };
    }
    const kept = visible.find(({ index }) => agrees(index, best.shift));
    if (kept) el.scrollTop += after[kept.index + best.shift].box().top - kept.top;
  };
}
