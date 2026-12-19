export default function Logo({ size = 28 }: { size?: number }) {
  return (
    <span className="logo" style={{ fontSize: size }} data-tauri-drag-region>
      HEARTH
    </span>
  );
}
