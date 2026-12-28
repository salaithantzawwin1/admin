type HistoryGuard = (delta: number) => void;

let installed = false;
let activeGuard: HistoryGuard | null = null;
let currentIdx: number | null = null;
let restoringPop = false;

function readIdx(): number | null {
  const state = window.history.state as { idx?: unknown } | null;
  return typeof state?.idx === 'number' ? state.idx : null;
}

export function installHistoryGuard() {
  if (installed) return;
  installed = true;
  window.addEventListener('popstate', (event) => {
    const nextIdx = readIdx();
    if (restoringPop) {
      restoringPop = false;
      currentIdx = nextIdx;
      return;
    }
    if (activeGuard && currentIdx !== null && nextIdx !== null && nextIdx !== currentIdx) {
      const delta = nextIdx - currentIdx;
      event.stopImmediatePropagation();
      restoringPop = true;
      window.history.go(-delta);
      activeGuard(delta);
      return;
    }
    currentIdx = nextIdx;
  });
}

export function setHistoryGuard(guard: HistoryGuard | null) {
  activeGuard = guard;
  if (guard) {
    currentIdx = readIdx();
    restoringPop = false;
  }
}

export function leaveWithHistory(delta: number) {
  activeGuard = null;
  window.history.go(delta);
}
