// iPhone / iPad: Safari (and Chrome/Edge on iOS 16.4+) install web apps from the Share menu,
// with no programmatic prompt. This sheet walks the user through it.

const ShareIcon = () => (
  <svg width="18" height="22" viewBox="0 0 18 22" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 14V1.5M4.5 6 9 1.5 13.5 6" />
    <path d="M6 9H3a1.5 1.5 0 0 0-1.5 1.5v9A1.5 1.5 0 0 0 3 21h12a1.5 1.5 0 0 0 1.5-1.5v-9A1.5 1.5 0 0 0 15 9h-3" />
  </svg>
);

export function IosInstall({ onClose }: { onClose: () => void }) {
  const ipad = /iPad/.test(navigator.userAgent) || navigator.maxTouchPoints > 1 && !/iPhone/.test(navigator.userAgent);
  return (
    <div className="modal-backdrop sheet" onClick={onClose}>
      <div className="modal ios-install" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Install ToneCraft">
        <header>
          <h2>Install ToneCraft on your {ipad ? 'iPad' : 'iPhone'}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="modal-body">
          <div className="app-tile">
            <img src="/icons/apple-touch-icon.png" alt="" width="56" height="56" />
            <div>
              <strong>ToneCraft</strong>
              <small>Opens full screen from your Home Screen and works offline.</small>
            </div>
          </div>
          <ol className="ios-steps">
            <li>
              <span className="n">1</span>
              <span>
                Tap the <b>Share</b> button <i className="glyph"><ShareIcon /></i> {ipad ? 'at the top of Safari' : 'at the bottom of Safari'}
              </span>
            </li>
            <li>
              <span className="n">2</span>
              <span>
                Scroll down and tap <b>Add to Home Screen</b> <i className="glyph plus">＋</i>
              </span>
            </li>
            <li>
              <span className="n">3</span>
              <span>
                Tap <b>Add</b>. ToneCraft appears on your Home Screen like any other app.
              </span>
            </li>
          </ol>
          <p className="note muted">In Chrome or Edge on iPhone, the Share button is in the address bar. If you don't see “Add to Home Screen”, open this page in Safari.</p>
        </div>
        <footer>
          <button className="btn primary block" onClick={onClose}>
            Got it
          </button>
        </footer>
      </div>
      {!ipad && <div className="ios-arrow" aria-hidden>↓</div>}
    </div>
  );
}
