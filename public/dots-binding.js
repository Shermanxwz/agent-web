// One binding for the dock, settings and model pickers. A failed request or
// a partial event carries no information about whether Dots was disconnected.
export let dotsSubscriptions = null;
export let dotsVersion = 0;

export function acceptDotsSubscriptions(summary, requestedAt = dotsVersion) {
  if (requestedAt !== dotsVersion || !Number.isInteger(summary?.activeCount) || summary.activeCount < 0) return;
  const events = Array.isArray(summary.events) && summary.events.length
    ? summary.events : Array.isArray(summary.items) ? summary.items.map(item => item?.name).filter(Boolean) : [];
  if (summary.activeCount && typeof summary.bound !== 'boolean' && !events.length) return;
  const bound = summary.activeCount > 0 && (typeof summary.bound === 'boolean' ? summary.bound : events.includes('message.created'));
  const previous = dotsSubscriptions;
  dotsSubscriptions = { ...summary, bound };
  dotsVersion++;
  if (previous?.bound !== bound || previous?.activeCount !== summary.activeCount || previous?.revision !== summary.revision) {
    window.dispatchEvent(new CustomEvent('cweb:dots-binding', {
      detail: { subscriptions: dotsSubscriptions, availabilityChanged: previous?.bound !== bound },
    }));
  }
}

window.addEventListener('cweb:dots-connected', e => acceptDotsSubscriptions(e.detail?.snapshot?.subscriptions));
window.addEventListener('cweb:dots-event', ({ detail }) => {
  if (detail?.type === 'subscription') acceptDotsSubscriptions(detail.subscriptions);
  if (detail?.type === 'snapshot') acceptDotsSubscriptions(detail.snapshot?.subscriptions);
});
