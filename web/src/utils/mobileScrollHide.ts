/**
 * Pure scroll-direction state machine for mobile bottom bar / composer auto-hide.
 *
 * Prevents scroll-feedback oscillation when hiding/showing a flex-sibling composer changes
 * the scroll container's `clientHeight`, and ignores iOS rubber-band overscroll and
 * programmatic auto-scrolls.
 */
export interface MobileScrollHideState {
  collapsed: boolean;
  lastScrollTop: number;
  downAccum: number;
  upAccum: number;
  lockUntil: number;
  initialized: boolean;
}

export interface MobileScrollHideSample {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  now: number;
  isMobile: boolean;
  isFocused?: boolean;
  programmatic?: boolean;
  hideThresholdPx?: number;
  showThresholdPx?: number;
  minOverflowPx?: number;
  cooldownMs?: number;
}

export function createMobileScrollHideState(collapsed = false): MobileScrollHideState {
  return {
    collapsed,
    lastScrollTop: 0,
    downAccum: 0,
    upAccum: 0,
    lockUntil: 0,
    initialized: false,
  };
}

export function stepMobileScrollHide(
  state: MobileScrollHideState,
  sample: MobileScrollHideSample
): { next: MobileScrollHideState; changed: boolean } {
  const hideThreshold = sample.hideThresholdPx ?? 28;
  const showThreshold = sample.showThresholdPx ?? 36;
  const minOverflow = sample.minOverflowPx ?? 120;
  const cooldownMs = sample.cooldownMs ?? 320;

  const maxScrollTop = Math.max(0, sample.scrollHeight - sample.clientHeight);
  const clampedTop = Math.min(maxScrollTop, Math.max(0, sample.scrollTop));

  if (!sample.isMobile) {
    const changed = state.collapsed;
    return {
      next: {
        collapsed: false,
        lastScrollTop: clampedTop,
        downAccum: 0,
        upAccum: 0,
        lockUntil: 0,
        initialized: true,
      },
      changed,
    };
  }

  if (sample.isFocused) {
    const changed = state.collapsed;
    return {
      next: {
        collapsed: false,
        lastScrollTop: clampedTop,
        downAccum: 0,
        upAccum: 0,
        lockUntil: changed ? sample.now + cooldownMs : state.lockUntil,
        initialized: true,
      },
      changed,
    };
  }

  if (maxScrollTop < minOverflow) {
    const changed = state.collapsed;
    return {
      next: {
        collapsed: false,
        lastScrollTop: clampedTop,
        downAccum: 0,
        upAccum: 0,
        lockUntil: changed ? sample.now + cooldownMs : state.lockUntil,
        initialized: true,
      },
      changed,
    };
  }

  if (!state.initialized || sample.programmatic || sample.now < state.lockUntil) {
    return {
      next: {
        ...state,
        lastScrollTop: clampedTop,
        downAccum: 0,
        upAccum: 0,
        initialized: true,
      },
      changed: false,
    };
  }

  const delta = clampedTop - state.lastScrollTop;
  if (delta === 0) {
    return { next: state, changed: false };
  }

  // Always reveal when scrolled back to the very top of the view
  if (clampedTop <= 8 && state.collapsed) {
    return {
      next: {
        collapsed: false,
        lastScrollTop: clampedTop,
        downAccum: 0,
        upAccum: 0,
        lockUntil: sample.now + cooldownMs,
        initialized: true,
      },
      changed: true,
    };
  }

  if (delta > 0) {
    const downAccum = state.downAccum + delta;
    if (!state.collapsed && clampedTop > 24 && downAccum >= hideThreshold) {
      return {
        next: {
          collapsed: true,
          lastScrollTop: clampedTop,
          downAccum: 0,
          upAccum: 0,
          lockUntil: sample.now + cooldownMs,
          initialized: true,
        },
        changed: true,
      };
    }
    return {
      next: {
        ...state,
        lastScrollTop: clampedTop,
        downAccum,
        upAccum: 0,
      },
      changed: false,
    };
  }

  // delta < 0 (scrolling upward)
  const upAccum = state.upAccum + -delta;
  if (state.collapsed && upAccum >= showThreshold) {
    return {
      next: {
        collapsed: false,
        lastScrollTop: clampedTop,
        downAccum: 0,
        upAccum: 0,
        lockUntil: sample.now + cooldownMs,
        initialized: true,
      },
      changed: true,
    };
  }
  return {
    next: {
      ...state,
      lastScrollTop: clampedTop,
      downAccum: 0,
      upAccum,
    },
    changed: false,
  };
}
