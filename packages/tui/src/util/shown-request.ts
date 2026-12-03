/**
 * The permission or question request a session shows: the one already shown while the server still lists it,
 * otherwise the first. Requests are sorted by id, so without this a newer request (a root session's while a
 * subagent's is shown) would take the shown one's place under a mounted prompt. Adapted from upstream 32f694892e.
 */
export function shownRequest<T extends { id: string }>(requests: readonly T[], previous?: { id: string }) {
  return requests.find((request) => request.id === previous?.id) ?? requests[0]
}
