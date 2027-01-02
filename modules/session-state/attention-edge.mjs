const BUSY_STATUSES = new Set(['working', 'thinking', 'blocked', 'awaiting_response']);

export function nextRememberedStatus(previous, status) {
  const value = String(status || '');
  if (value === 'ready' || BUSY_STATUSES.has(value)) return value;
  return previous;
}

export function isFinishedWorkEdge(previous, status) {
  return String(status || '') === 'ready' && BUSY_STATUSES.has(previous);
}

// The snapshot revision moves while a prompt waits, so a blocked prompt keeps its first one until it changes or unblocks.
export function promptIdentity(previous, state) {
  const promptFingerprint = state?.status === 'blocked' ? state.interaction?.fingerprint : '';
  const same = promptFingerprint && previous?.promptFingerprint === promptFingerprint;
  return { promptFingerprint, promptRevision: same ? previous.promptRevision : state?.revision };
}

export { BUSY_STATUSES };
