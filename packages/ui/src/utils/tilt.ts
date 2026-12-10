import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

export function isReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const root = document.documentElement;
  if (root.dataset.reducedMotion === "true" || root.dataset.motion === "studio") return true;
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return true;
  }
  const raw = window.getComputedStyle(root).getPropertyValue("--ev-motion-scale").trim();
  if (raw !== "" && Number(raw) === 0) return true;
  return false;
}

/**
 * Hook React 19 para `anim.hover-tilt-glare` (inclinación 3D <= 4.5deg + reflejo especular).
 * Aislado de `motion.ts` para no arrastrar el motor WAAPI de modales en rutas ligeras del Storefront.
 */
export function useTiltGlare<T extends HTMLElement = HTMLElement>(enabled = true, maxDeg = 4.2) {
  const ref = useRef<T | null>(null);

  const reset = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.transform = "";
    el.style.setProperty("--ev-glare-op", "0");
  }, []);

  useEffect(() => {
    if (!enabled) reset();
    return reset;
  }, [enabled, reset]);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<T>) => {
      if (!enabled || event.pointerType !== "mouse" || isReducedMotion()) return;
      const el = ref.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const px = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const py = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
      const rx = ((0.5 - py) * 2 * maxDeg).toFixed(2);
      const ry = ((px - 0.5) * 2 * maxDeg).toFixed(2);
      el.style.transform = `perspective(760px) rotateX(${rx}deg) rotateY(${ry}deg)`;
      el.style.setProperty("--ev-gx", `${(px * 100).toFixed(1)}%`);
      el.style.setProperty("--ev-gy", `${(py * 100).toFixed(1)}%`);
      el.style.setProperty("--ev-glare-op", "1");
    },
    [enabled, maxDeg],
  );

  return {
    ref,
    tiltProps: enabled
      ? {
          onPointerMove,
          onPointerLeave: reset,
          onPointerCancel: reset,
        }
      : {},
  };
}
