const offscreen = "data-agent-offscreen";
const pageHidden = "data-agent-avatar-page-hidden";

function watchAvatars(document: Document) {
  const targets = new Map<Element, number>();
  const window = document.defaultView;
  // The implicit root includes clipping by every ancestor scroll container.
  const observer = window?.IntersectionObserver && new window.IntersectionObserver(entries => {
    for (const { target, time, isIntersecting } of entries) {
      const observedAt = targets.get(target);
      // A record may have been queued before the avatar's current subscription.
      if (observedAt === undefined || time < observedAt) continue;
      target.toggleAttribute(offscreen, !isIntersecting);
    }
  });

  // Page visibility is independent of scroll geometry. Keep the observations
  // in place across tab switches and change only one attribute for the page.
  const update = () => document.documentElement.toggleAttribute(pageHidden, document.visibilityState === "hidden");
  document.addEventListener("visibilitychange", update);
  update();

  return {
    observe(target: HTMLElement) {
      targets.set(target, window?.performance.now() ?? 0);
      observer?.observe(target);
    },
    unobserve(target: HTMLElement) {
      targets.delete(target);
      observer?.unobserve(target);
      target.removeAttribute(offscreen);
      if (targets.size) return;
      observer?.disconnect();
      document.removeEventListener("visibilitychange", update);
      document.documentElement.removeAttribute(pageHidden);
      watchers.delete(document);
    },
  };
}

const watchers = new WeakMap<Document, ReturnType<typeof watchAvatars>>();

export function observeAgentAvatar(target: HTMLElement): () => void {
  const document = target.ownerDocument;
  let watcher = watchers.get(document);
  if (!watcher) {
    watcher = watchAvatars(document);
    watchers.set(document, watcher);
  }
  watcher.observe(target);
  return () => watcher.unobserve(target);
}
