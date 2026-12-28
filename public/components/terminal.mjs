import { h, Fragment } from 'preact';
import { useRef, useEffect, useLayoutEffect, useMemo } from 'preact/hooks';
import { ansiToHtml } from '../lib/ansi-to-html.mjs';
import { trimUrl } from '../lib/links.mjs';
import { holdPlace } from '../lib/hold-place.mjs';

export function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function escapeHtml(text = '') {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(escapedUrl) {
  try {
    const href = escapedUrl.replace(/&amp;/g, '&');
    const parsed = new URL(href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return escapeHtml(parsed.href);
  } catch {
    return '';
  }
}

// Bare URLs become links; a terminal hyperlink is already one.
function linkifyHtml(text = '') {
  return text.replace(
    /<a\b[^>]*>[\s\S]*?<\/a>|(?<![A-Za-z0-9])https?:\/\/(?:(?!&quot;|&#39;)[^\s<>"'`[\]])+/g,
    (match) => {
      if (match.startsWith('<')) return match;
      const url = trimUrl(match);
      const href = safeHref(url);
      return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>${match.slice(url.length)}` : match;
    }
  );
}

// Live output follows only a view that is effectively at the bottom (sub-pixel rounding aside):
// a reader who scrolled up even a line keeps their place.
export function readScrollSnapshot({ scrollTop, scrollHeight, clientHeight }) {
  const distanceFromBottom = Math.max(0, scrollHeight - scrollTop - clientHeight);
  return { scrollTop, scrollHeight, clientHeight, distanceFromBottom, atBottom: distanceFromBottom <= 2 };
}

// Whether a view last measured as `snapshot` still follows its newest output. A scroll counts before
// its event arrives; output that grew below the view does not end following, nor does the browser
// moving the view up because the content got shorter.
export function isFollowing(snapshot, el) {
  const shrunk = Math.max(0, snapshot.scrollHeight - el.scrollHeight);
  return readScrollSnapshot(el).atBottom || (snapshot.atBottom && el.scrollTop >= snapshot.scrollTop - shrunk);
}

export function Terminal({
  content,
  maxHeight = '500px',
  fullHeight = false,
  ansiColors = false,
  captureKeyboard = false,
  onTerminalKeyDown = null,
  autoFocusKeyboard = false,
  onLoadMore = null,
  hasMore = false,
  loadingMore = false,
  resetKey = '',
}) {
  const ref = useRef(null);
  const userScrollIntent = useRef(false);
  const suppressLoadMoreUntil = useRef(0);
  const pendingPrepend = useRef(false);
  const wasLoadingMore = useRef(loadingMore);
  const previousResetKey = useRef(resetKey);
  const scrollSnapshot = useRef({
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    distanceFromBottom: 0,
    atBottom: true,
  });

  function rememberScrollPosition(el = ref.current) {
    if (!el) return scrollSnapshot.current;
    scrollSnapshot.current = readScrollSnapshot(el);
    return scrollSnapshot.current;
  }

  function setScrollTop(el, top) {
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.max(0, Math.min(maxTop, top));
    rememberScrollPosition(el);
  }

  // Taken while the pane still shows the old content, for a reader who has scrolled up.
  const restorePlace = useMemo(
    () => (ref.current && !isFollowing(scrollSnapshot.current, ref.current) ? holdPlace(ref.current) : null),
    [content, resetKey, loadingMore],
  );

  // Pinned to the newest output, the view snaps so a whole line sits at the top edge, never a
  // half-cut one: the body gets just enough bottom space to lift the cut line out of view.
  // The padding is never reset before measuring (that would resize the body, fire the resize
  // observer and undo the snap on the next frame): it changes only when a row is cut, and wraps
  // at one line height so it never holds more than a line of blank space.
  function pinToBottom(el) {
    const body = el.querySelector('.terminal-body');
    setScrollTop(el, el.scrollHeight);
    const box = el.getBoundingClientRect();
    const top = box.top + el.clientTop;
    const caret = body && el.scrollTop > 0 && document.caretRangeFromPoint?.(box.left + 24, top + 1);
    const line = caret ? caret.startContainer.parentElement : null;
    if (!line || !body.contains(line)) return;
    const glyph = caret.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(line).lineHeight);
    const lineTop = glyph.top - (lineHeight - glyph.height) / 2;
    if (lineTop >= top - 0.5 || lineTop + lineHeight <= top + 0.5) return;
    body.style.paddingBottom = `${Math.ceil(((parseFloat(body.style.paddingBottom) || 0) + lineTop + lineHeight - top) % lineHeight)}px`;
    setScrollTop(el, el.scrollHeight);
  }

  function scrollToBottomWithRetries() {
    if (!ref.current) return undefined;
    const el = ref.current;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    suppressLoadMoreUntil.current = now + 250;
    pinToBottom(el);
    const requestFrame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (callback) => setTimeout(callback, 0);
    const cancelFrame = typeof cancelAnimationFrame === 'function'
      ? cancelAnimationFrame
      : clearTimeout;
    const repin = () => { if (isFollowing(scrollSnapshot.current, el)) pinToBottom(el); };
    const frame = requestFrame(repin);
    const timer = setTimeout(repin, 80);
    return () => {
      cancelFrame(frame);
      clearTimeout(timer);
    };
  }

  useLayoutEffect(() => {
    if (!ref.current) return undefined;
    const el = ref.current;
    const snapshot = scrollSnapshot.current;
    const resetChanged = previousResetKey.current !== resetKey;
    previousResetKey.current = resetKey;
    const loadEnded = wasLoadingMore.current && !loadingMore;
    wasLoadingMore.current = loadingMore;

    if (resetChanged) {
      pendingPrepend.current = false;
      userScrollIntent.current = false;
      return scrollToBottomWithRetries();
    }

    // A tap's request ends on the render where loadingMore drops; if it added output, show it
    // with the join mid-view. Live output during the request is handled as usual.
    if (pendingPrepend.current && loadEnded) {
      pendingPrepend.current = false;
      const added = el.scrollHeight - snapshot.scrollHeight;
      if (added > 0) {
        setScrollTop(el, Math.max(0, added - el.clientHeight / 2));
        return undefined;
      }
    }

    if (!restorePlace) {
      return scrollToBottomWithRetries();
    }

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    suppressLoadMoreUntil.current = now + 250;
    // The capture is a sliding window: rows leave its top as output arrives, and loads add them there.
    restorePlace();
    rememberScrollPosition(el);
    return undefined;
  }, [content, resetKey, loadingMore]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;

    let frame;
    const keepBottomPinned = () => {
      if (!isFollowing(scrollSnapshot.current, el)) return;
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
      const requestFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (callback) => setTimeout(callback, 0);
      frame = requestFrame(() => {
        frame = undefined;
        if (ref.current && isFollowing(scrollSnapshot.current, ref.current)) {
          pinToBottom(ref.current);
        }
      });
    };
    const observer = new ResizeObserver(keepBottomPinned);
    observer.observe(el);
    // Web fonts change line boxes after the first layout; snap again once they have loaded.
    document.fonts?.ready.then(keepBottomPinned);
    const body = el.querySelector('.terminal-body');
    if (body) observer.observe(body);

    return () => {
      observer.disconnect();
      if (frame !== undefined) {
        const cancelFrame = typeof cancelAnimationFrame === 'function'
          ? cancelAnimationFrame
          : clearTimeout;
        cancelFrame(frame);
      }
    };
  }, [resetKey]);

  function handleScroll() {
    if (!ref.current) return;
    const el = ref.current;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // A pane resized since the last pin has not been scrolled by the reader.
    const following = isFollowing(scrollSnapshot.current, el);
    const snapshot = rememberScrollPosition(el);
    snapshot.atBottom = following;
    // The top fade only covers rows that have actually scrolled out of view; pinned to the bottom
    // the view is snapped to a whole line (where the browser can locate it), so it needs none.
    el.classList.toggle('terminal-scrolled', el.scrollTop > 0 && (!snapshot.atBottom || !document.caretRangeFromPoint));
    if (snapshot.atBottom) {
      userScrollIntent.current = false;
    }

    if (
      hasMore &&
      onLoadMore &&
      !loadingMore &&
      userScrollIntent.current &&
      now >= suppressLoadMoreUntil.current &&
      el.scrollTop < 60
    ) {
      onLoadMore();
    }
  }

  function markUserScrollIntent() {
    userScrollIntent.current = true;
  }

  useEffect(() => {
    if (captureKeyboard && autoFocusKeyboard && ref.current) {
      ref.current.focus({ preventScroll: true });
    }
  }, [captureKeyboard, autoFocusKeyboard]);

  function focusTerminal() {
    if (captureKeyboard && ref.current) {
      ref.current.focus();
    }
  }

  function handlePointerDown() {
    markUserScrollIntent();
    // Focus before the click completes so the next arrow/key event stays
    // attached to the terminal across live pane redraws.
    focusTerminal();
  }

  function loadMoreFromClick() {
    pendingPrepend.current = true;
    rememberScrollPosition();
    onLoadMore?.();
  }

  const style = fullHeight
    // Fills the panel so the controls stay pinned at the bottom; a short history reads from the top.
    ? 'min-height:0; overflow:auto; overflow-anchor:none'
    : `max-height:${maxHeight}; min-height:200px; overflow-anchor:none`;

  const normalizedContent = typeof content === 'string' ? content.replace(/\r/g, '') : '';
  const rows = normalizedContent.split('\n').map((line) => line.replace(/[ \t]+$/g, ''));
  // A tmux capture ends in the pane's unused rows; they are not output, so they are dropped.
  while (rows.length && /^(?:[ \t]|\x1b\[[0-9;]*m)*$/.test(rows.at(-1))) rows.pop();
  const trimmedContent = rows.join('\n');
  const plainContent = stripAnsi(trimmedContent || '');
  const htmlBody = ansiColors
    ? linkifyHtml(ansiToHtml(trimmedContent || ''))
    : linkifyHtml(escapeHtml(plainContent));

  // The pill sits above the scrolling transcript, not inside it, so no scroll position can cut it.
  // A pill, not a focusable button: keys typed in the terminal must keep going to the session.
  const loadMore = hasMore && onLoadMore ? h('div', {
    class: 'terminal-load-more',
    onClick: !loadingMore ? loadMoreFromClick : undefined,
  }, loadingMore ? 'Loading…' : 'Load earlier output') : null;

  const pane = h(
    'div',
    {
      ref,
      class: `terminal ${fullHeight ? 'terminal-fullheight' : ''} ${captureKeyboard ? 'terminal-interactive' : ''}`,
      style,
      tabIndex: captureKeyboard ? 0 : undefined,
      onClick: focusTerminal,
      onPointerDown: handlePointerDown,
      onWheel: markUserScrollIntent,
      onTouchStart: markUserScrollIntent,
      onScroll: handleScroll,
      onKeyDown: captureKeyboard ? onTerminalKeyDown : undefined,
      title: captureKeyboard ? 'Click terminal and type to send keys' : undefined,
    },
    h('div', { class: 'terminal-body', dangerouslySetInnerHTML: { __html: htmlBody } }),
  );
  // Always the same shape: a remounted pane would leave the resize observer on the old one.
  return h(Fragment, null, loadMore, pane);
}

// The CLI's status lines (see splitCliFooter) as one strip under the transcript. With onRestart,
// Claude Code's "Restart to update" is a button for it (disabled while a restart runs).
export function CliStatus({ lines = [], onRestart = null, restarting = false }) {
  if (!lines.length) return null;
  const button = `<button type="button" class="terminal-status-restart"${restarting ? ' disabled' : ''}>Restart to update</button>`;
  return h('div', {
    class: 'terminal-status',
    onClick: onRestart ? (event) => { if (event.target.closest('.terminal-status-restart:not(:disabled)')) onRestart(); } : undefined,
  }, lines.map((line) => {
    const html = linkifyHtml(ansiToHtml(line));
    return h('span', { dangerouslySetInnerHTML: { __html: onRestart ? html.replace('Restart to update', button) : html } });
  }));
}
