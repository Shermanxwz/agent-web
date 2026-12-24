// Touch- and gesture-aware timeline auto-scroll controller.
// Keeps streaming conversations pinned to the bottom only while auto-scroll is
// enabled AND the user has not touched/dragged/scrolled upward to inspect history.

export function createTimelineScrollController(
  el,
  {
    nearThreshold = 96,
    reattachThreshold = 24,
    isAutoScrollEnabled = () => true,
    onStateChange = null,
    raf = (fn) => globalThis.requestAnimationFrame(fn),
    cancelRaf = (id) => globalThis.cancelAnimationFrame(id),
    now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()),
  } = {},
) {
  let detached = false;
  let touching = false;
  let touchStartY = null;
  let touchLastY = null;
  let touchDraggedUp = false;
  let touchDraggedDown = false;
  let lastScrollTop = el ? Number(el.scrollTop || 0) : 0;
  let pendingRafId = null;
  let programmaticUntil = 0;

  function distanceFromBottom() {
    if (!el) return 0;
    return Math.max(0, Number(el.scrollHeight || 0) - Number(el.scrollTop || 0) - Number(el.clientHeight || 0));
  }

  function isNearBottom() {
    return distanceFromBottom() < nearThreshold;
  }

  function cancelPending() {
    if (pendingRafId !== null) {
      try { cancelRaf(pendingRafId); } catch {}
      pendingRafId = null;
    }
  }

  function notify() {
    try { onStateChange?.(); } catch {}
  }

  function canAutoFollow() {
    return Boolean(isAutoScrollEnabled()) && !detached && !touching;
  }

  function shouldShowJumpBottom() {
    const dist = distanceFromBottom();
    return dist >= nearThreshold || (detached && dist > reattachThreshold);
  }

  function applyBottom() {
    if (!el) return;
    programmaticUntil = now() + 90;
    el.scrollTop = el.scrollHeight;
    lastScrollTop = Number(el.scrollTop || 0);
    notify();
  }

  function syncScrollPosition(nextTop) {
    if (!el) return;
    programmaticUntil = now() + 60;
    if (typeof nextTop === 'number' && Number.isFinite(nextTop)) {
      el.scrollTop = nextTop;
    }
    lastScrollTop = Number(el.scrollTop || 0);
    notify();
  }

  function scrollToBottom({ force = false, immediate = false, respectTouch = true } = {}) {
    if (!el) return false;
    if (force) {
      if (respectTouch && touching) return false;
      detached = false;
      touchDraggedUp = false;
      cancelPending();
      if (immediate) {
        applyBottom();
        // Catch one post-layout frame (e.g. image/font height), cancellable on touchstart.
        pendingRafId = raf(() => {
          pendingRafId = null;
          if (detached || touching) return;
          applyBottom();
        });
      } else {
        pendingRafId = raf(() => {
          pendingRafId = null;
          if (respectTouch && (touching || detached)) return;
          applyBottom();
        });
      }
      return true;
    }

    if (!canAutoFollow()) return false;
    if (pendingRafId !== null) return true;
    pendingRafId = raf(() => {
      pendingRafId = null;
      if (!canAutoFollow()) return;
      applyBottom();
    });
    return true;
  }

  function resetPinned() {
    detached = false;
    touchDraggedUp = false;
    cancelPending();
    lastScrollTop = el ? Number(el.scrollTop || 0) : 0;
    notify();
  }

  function detach() {
    detached = true;
    cancelPending();
    notify();
  }

  function onTouchStart(event) {
    touching = true;
    touchDraggedUp = false;
    touchDraggedDown = false;
    const y = event?.touches?.[0]?.clientY;
    touchStartY = typeof y === 'number' ? y : null;
    touchLastY = touchStartY;
    cancelPending();
  }

  function onTouchMove(event) {
    const y = event?.touches?.[0]?.clientY;
    if (typeof y !== 'number') return;
    if (touchStartY === null) touchStartY = y;
    const totalDy = y - touchStartY;
    const stepDy = touchLastY !== null ? y - touchLastY : 0;
    touchLastY = y;
    // Finger moving downward pulls older messages down (scrolling UP away from bottom).
    if (totalDy > 4 || stepDy > 2) {
      touchDraggedUp = true;
      touchDraggedDown = false;
      if (!detached) detached = true;
      cancelPending();
      notify();
    } else if (totalDy < -12 && stepDy < -2) {
      touchDraggedUp = false;
      touchDraggedDown = true;
      if (detached && distanceFromBottom() <= reattachThreshold) {
        detached = false;
        notify();
      }
    }
  }

  function onTouchEnd() {
    touching = false;
    touchStartY = null;
    touchLastY = null;
    if (touchDraggedDown && detached && distanceFromBottom() <= reattachThreshold) {
      detached = false;
    }
    touchDraggedUp = false;
    touchDraggedDown = false;
    notify();
  }

  function onWheel(event) {
    const dy = Number(event?.deltaY || 0);
    if (dy < -1) {
      if (!detached) detached = true;
      cancelPending();
      notify();
    } else if (dy > 1 && detached && distanceFromBottom() <= reattachThreshold) {
      detached = false;
      notify();
    }
  }

  function onScroll() {
    if (!el) return;
    const curTop = Number(el.scrollTop || 0);
    const deltaTop = curTop - lastScrollTop;
    lastScrollTop = curTop;
    const dist = distanceFromBottom();

    if (now() >= programmaticUntil) {
      if (deltaTop < -1 && dist > 6) {
        detached = true;
        cancelPending();
      } else if (dist >= nearThreshold && deltaTop <= 0) {
        detached = true;
        cancelPending();
      } else if (detached && dist <= reattachThreshold && !touching && !touchDraggedUp && deltaTop > 0) {
        detached = false;
      }
    }
    notify();
  }

  if (el && typeof el.addEventListener === 'function') {
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
  }

  function destroy() {
    cancelPending();
    if (el && typeof el.removeEventListener === 'function') {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('scroll', onScroll);
    }
  }

  return {
    distanceFromBottom,
    isNearBottom,
    isDetached: () => detached,
    isTouching: () => touching,
    canAutoFollow,
    shouldShowJumpBottom,
    scrollToBottom,
    syncScrollPosition,
    resetPinned,
    detach,
    cancelPending,
    destroy,
  };
}
