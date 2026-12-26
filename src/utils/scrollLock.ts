// Ref-counted scroll lock helper to guarantee modals/viewers never leave
// document.body, document.documentElement, or #app-scroll-container stuck locked.

let activeLockCount = 0;

function resetAllScrollLocks() {
  if (typeof document === 'undefined') return;
  document.body.style.overflow = '';
  document.documentElement.style.overflow = '';
  const scrollContainer = document.getElementById('app-scroll-container');
  if (scrollContainer) {
    scrollContainer.style.overflow = '';
  }
}

export function acquireScrollLock(): () => void {
  if (typeof document === 'undefined') return () => {};

  activeLockCount += 1;
  document.body.style.overflow = 'hidden';
  document.documentElement.style.overflow = 'hidden';
  const scrollContainer = document.getElementById('app-scroll-container');
  if (scrollContainer) {
    scrollContainer.style.overflow = 'hidden';
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeLockCount = Math.max(0, activeLockCount - 1);
    if (activeLockCount === 0) {
      resetAllScrollLocks();
    }
  };
}

export function forceReleaseAllScrollLocks() {
  activeLockCount = 0;
  resetAllScrollLocks();
}
