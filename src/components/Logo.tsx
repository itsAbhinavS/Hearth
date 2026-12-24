/** Hearth's heart shield (the app icon), traced to a vector. The heart is cut out,
    so the background shows through it. Source: `src-tauri/app-icon.svg`. */
const SHIELD =
  "M199.8 0 191 2.5 183.2 7.5 102.8 77.5 98.8 76.5 42.2 43.8 34.8 40.5 29.5 39.5 20 40.5 12.8 43.8 5.5 50.2 2 56.5 0.2 63.5 0 253.5 2.2 274.8 6.5 290 14.8 308.2 25 323.2 193.8 492.8 200.5 497.8 205.5 498.5 212 495.2 375.8 332 389.2 315.5 397 302.2 404.5 282 408.5 257 408.5 65.5 406.2 56 399.5 46.5 388.8 40.5 378.2 39.5 372.5 40.8 364.8 44.5 311.8 75.2 305.8 77.8 224 6.8 214.5 1.5 208.2 0ZM106.5 172.2 119.8 168.5 131.2 166.8 141.8 166.8 156.5 169.2 165 171.8 179 178.2 189 185.2 202.8 198.2 205.2 199.2 223.8 182.2 231.5 177.2 243.8 171.8 267 166.8 285.5 167.8 307 174.5 326.2 186.5 340.2 201.5 349.5 217.5 356 241 356 261.8 352 279 343.2 297 335.5 307.2 212.2 431.2 207.2 434.5 202.2 434.8 196.5 431.2 77.5 312.2 65.2 297 57.2 280.8 52.8 263.8 51.8 249 54.8 230 60.8 213.8 70.5 198.5 83.5 185.5 97 176.5Z";

function LogoMark() {
  return (
    <svg className="logo-mark" viewBox="0 0 408.5 498.5" aria-hidden="true">
      <path d={SHIELD} fill="currentColor" fillRule="evenodd" />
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
