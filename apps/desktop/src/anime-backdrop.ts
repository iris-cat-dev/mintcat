const preferenceKey = 'mintcat.ui.anime-backdrop';
const preferenceChanged = 'mintcat-anime-backdrop-preference';

export function getAnimeBackdropEnabled(): boolean {
  try { return localStorage.getItem(preferenceKey) === 'true'; }
  catch { return false; }
}

export function applyAnimeBackdrop(enabled = getAnimeBackdropEnabled()): void {
  if (enabled) document.documentElement.dataset.animeBackdrop = 'true';
  else delete document.documentElement.dataset.animeBackdrop;
}

export function setAnimeBackdropEnabled(enabled: boolean): void {
  localStorage.setItem(preferenceKey, String(enabled));
  applyAnimeBackdrop(enabled);
  window.dispatchEvent(new Event(preferenceChanged));
}

export function initializeAnimeBackdrop(): () => void {
  applyAnimeBackdrop();
  const sync = (): void => applyAnimeBackdrop();
  window.addEventListener(preferenceChanged, sync);
  return () => {
    window.removeEventListener(preferenceChanged, sync);
    delete document.documentElement.dataset.animeBackdrop;
  };
}
