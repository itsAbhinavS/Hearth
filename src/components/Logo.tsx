/** The flame-over-hearth mark from the app icon (without its dark tile), drawn in the brand reds. */
function LogoMark() {
  return (
    <svg className="logo-mark" viewBox="128 84 256 364" aria-hidden="true">
      <path
        d="M256 92c18 64 92 104 92 196a92 92 0 0 1-184 0c0-46 22-76 44-100 6 34 22 54 40 62-8-58 2-110 8-158z"
        fill="#E50914"
      />
      <path
        d="M256 300c10 26 40 40 40 74a40 40 0 0 1-80 0c0-20 10-34 22-44 2 14 8 22 16 26-2-20 0-38 2-56z"
        fill="#ff6b3d"
      />
      <rect x="136" y="420" width="240" height="20" rx="10" fill="#E50914" />
    </svg>
  );
}

export default function Logo({ size = 28 }: { size?: number }) {
  return (
    <span className="logo" style={{ fontSize: size }} data-tauri-drag-region>
      <LogoMark />
      Hearth
    </span>
  );
}
