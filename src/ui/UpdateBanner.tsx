import { useEffect, useState } from 'react';

export interface UpdateEvent {
  state: 'checking' | 'available' | 'downloading' | 'ready' | 'none' | 'error' | 'manual';
  version?: string;
  percent?: number;
  message?: string;
}

/** Bridge exposed by the Electron preload script (undefined in the browser / PWA). */
export interface DesktopBridge {
  version: string;
  platform: string;
  onUpdate: (cb: (e: UpdateEvent) => void) => () => void;
  installUpdate: () => void;
  checkForUpdates: () => void;
  openReleases: () => void;
}

declare global {
  interface Window {
    tonecraftDesktop?: DesktopBridge;
  }
}

/** Desktop app only: shows auto-update progress from GitHub Releases and offers a restart. */
export function UpdateBanner() {
  const [ev, setEv] = useState<UpdateEvent | null>(null);
  const [hidden, setHidden] = useState(false);
  const bridge = window.tonecraftDesktop;
  useEffect(() => bridge?.onUpdate((e) => {
    setEv(e);
    if (e.state === 'ready' || e.state === 'manual') setHidden(false);
  }), [bridge]);
  if (!bridge || !ev || hidden) return null;
  if (ev.state === 'downloading')
    return (
      <div className="update-banner quiet" role="status">
        Downloading ToneCraft {ev.version} · {Math.round(ev.percent ?? 0)}%
      </div>
    );
  if (ev.state === 'ready')
    return (
      <div className="update-banner" role="status">
        <span>ToneCraft {ev.version} is ready to install.</span>
        <button className="btn primary sm" onClick={() => bridge.installUpdate()}>
          Restart & update
        </button>
        <button className="btn ghost sm" onClick={() => setHidden(true)}>
          Later
        </button>
      </div>
    );
  if (ev.state === 'manual')
    return (
      <div className="update-banner" role="status">
        <span>ToneCraft {ev.version} is available.</span>
        <button className="btn primary sm" onClick={() => bridge.openReleases()}>
          Download
        </button>
        <button className="btn ghost sm" onClick={() => setHidden(true)}>
          Later
        </button>
      </div>
    );
  return null;
}
