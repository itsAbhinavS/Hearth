import { RefObject, useCallback, useEffect, useRef, useState } from "react";

/** Gap between the thumb's track and the top bar / window bottom, in px. */
const TOP_GAP = 8;
const BOTTOM_GAP = 14;
const MIN_THUMB = 40;

type Thumb = { top: number; height: number; scrollable: boolean };

/**
 * A slim scrollbar that floats over the page, inset from the window edge, instead of
 * the native one (which always sits flush right and eats a strip of the hero image).
 * The page itself keeps native scrolling (wheel, keys, touchpad); this only draws
 * the thumb and lets you drag it.
 */
/** Inset of the track from the edges of a scrolling panel (`inside` mode), in px. */
const PANEL_GAP = 10;

/**
 * `inside`: the scroller is a panel, not the whole page, so the track follows the
 * panel's box and sits just inside its right edge.
 */
export default function OverlayScrollbar({ target, inside = false }: { target: RefObject<HTMLElement | null>; inside?: boolean }) {
  const [thumb, setThumb] = useState<Thumb>({ top: 0, height: 0, scrollable: false });
  const [active, setActive] = useState(false);
  const [dragging, setDragging] = useState(false);
  const idle = useRef(0);
  const drag = useRef<{ y: number; scroll: number } | null>(null);

  const trackBounds = useCallback(() => {
    const el = target.current;
    if (inside) {
      const r = el?.getBoundingClientRect();
      if (!r) return { top: 0, height: 0, right: 10 };
      return { top: r.top + PANEL_GAP, height: r.height - 2 * PANEL_GAP, right: window.innerWidth - r.right + 4 };
    }
    const barH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--bar-h")) || 64;
    const top = barH + TOP_GAP;
    const height = (el?.clientHeight ?? 0) - top - BOTTOM_GAP;
    return { top, height, right: 10 };
  }, [target, inside]);

  const update = useCallback(() => {
    const el = target.current;
    if (!el) return;
    const { top, height } = trackBounds();
    const max = el.scrollHeight - el.clientHeight;
    if (max <= 1 || height <= 0) {
      setThumb((t) => (t.scrollable ? { top: 0, height: 0, scrollable: false } : t));
      return;
    }
    const h = Math.max(MIN_THUMB, (height * el.clientHeight) / el.scrollHeight);
    setThumb({ top: top + ((height - h) * el.scrollTop) / max, height: h, scrollable: true });
  }, [target, trackBounds]);

  // Brighter while scrolling, then settle back.
  const poke = useCallback(() => {
    setActive(true);
    clearTimeout(idle.current);
    idle.current = window.setTimeout(() => setActive(false), 900);
  }, []);

  useEffect(() => {
    const el = target.current;
    if (!el) return;
    const onScroll = () => {
      update();
      poke();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // Content grows when posters load, videos are added, people appear…
    const ro = new ResizeObserver(update);
    ro.observe(el);
    Array.from(el.children).forEach((c) => ro.observe(c));
    const mo = new MutationObserver(() => {
      Array.from(el.children).forEach((c) => ro.observe(c));
      update();
    });
    mo.observe(el, { childList: true });
    // A panel can move without changing size (the window resizes, people appear above it).
    window.addEventListener("resize", update);
    update();
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", update);
      clearTimeout(idle.current);
    };
  }, [target, update, poke]);

  function startDrag(e: React.PointerEvent) {
    const el = target.current;
    if (!el) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, scroll: el.scrollTop };
    setDragging(true);
  }

  function moveDrag(e: React.PointerEvent) {
    const el = target.current;
    if (!el || !drag.current) return;
    const { height } = trackBounds();
    const max = el.scrollHeight - el.clientHeight;
    const travel = height - thumb.height;
    if (travel > 0) el.scrollTop = drag.current.scroll + ((e.clientY - drag.current.y) * max) / travel;
  }

  function endDrag() {
    drag.current = null;
    setDragging(false);
  }

  // Clicking the empty track jumps a page towards the click.
  function trackClick(e: React.MouseEvent) {
    const el = target.current;
    if (!el || e.target !== e.currentTarget) return;
    const below = e.clientY > thumb.top + thumb.height;
    el.scrollBy({ top: (below ? 1 : -1) * el.clientHeight * 0.85, behavior: "smooth" });
  }

  if (!thumb.scrollable) return null;
  const { top, height, right } = trackBounds();
  return (
    <div className="overlay-scroll" style={{ top, height, right }} onClick={trackClick}>
      <div
        className={`overlay-thumb ${active ? "active" : ""} ${dragging ? "dragging" : ""}`}
        style={{ transform: `translateY(${thumb.top - top}px)`, height: thumb.height }}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      />
    </div>
  );
}
