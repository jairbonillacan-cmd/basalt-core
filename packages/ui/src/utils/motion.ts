import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

export type ModalAnimationVariant =
  | "fade-scale"
  | "spring-pop"
  | "radial-origin"
  | "flip-morph"
  | "flow-in-blur"
  | "sheet-slide"
  | "danger-pop"
  | "liquid-goo"
  | "instant-kbd";

export type MotionMode = "storefront" | "studio" | "reduced";

const MOTION_STORAGE_KEY = "eventos:motion-mode";
const LIQUID_GOO_SVG_ID = "ev-liquid-goo";
const LIQUID_GOO_FILTER_ID = "ev-liquid-goo-filter";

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

export function getMotionScale(): number {
  if (isReducedMotion()) return 0;
  if (typeof window === "undefined" || typeof document === "undefined") return 1;
  const raw = Number.parseFloat(
    window.getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale"),
  );
  return Number.isFinite(raw) && raw >= 0 ? raw : 1;
}

export function applyMotionMode(mode: MotionMode): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (mode === "studio") {
    root.setAttribute("data-motion", "studio");
    root.removeAttribute("data-reduced-motion");
  } else if (mode === "reduced") {
    root.setAttribute("data-reduced-motion", "true");
    root.removeAttribute("data-motion");
  } else {
    root.removeAttribute("data-motion");
    root.removeAttribute("data-reduced-motion");
  }
  try {
    if (mode === "storefront") window.localStorage.removeItem(MOTION_STORAGE_KEY);
    else window.localStorage.setItem(MOTION_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors when blocked
  }
}

/**
 * Inyecta una sola vez (singleton) el filtro SVG `<svg id="ev-liquid-goo">` bajo demanda
 * solo cuando se abre un modal con `animation="liquid-goo"` y el usuario permite motion.
 */
export function ensureLiquidGooFilter(): Element | null {
  if (typeof document === "undefined" || !document.body || isReducedMotion()) return null;
  const existing = document.getElementById(LIQUID_GOO_FILTER_ID);
  if (existing && existing.tagName.toLowerCase() === "filter") return existing;

  const SVG_NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.id = LIQUID_GOO_SVG_ID;
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.style.cssText = "position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;";

  const defs = document.createElementNS(SVG_NS, "defs");
  const filter = document.createElementNS(SVG_NS, "filter");
  filter.id = LIQUID_GOO_FILTER_ID;
  filter.setAttribute("x", "-35%");
  filter.setAttribute("y", "-35%");
  filter.setAttribute("width", "170%");
  filter.setAttribute("height", "170%");

  const blur = document.createElementNS(SVG_NS, "feGaussianBlur");
  blur.setAttribute("in", "SourceGraphic");
  blur.setAttribute("stdDeviation", "14");

  const matrix = document.createElementNS(SVG_NS, "feColorMatrix");
  matrix.setAttribute("type", "matrix");
  matrix.setAttribute("values", "1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 18 -8");

  filter.append(blur, matrix);
  defs.appendChild(filter);
  svg.appendChild(defs);
  document.body.appendChild(svg);
  return filter;
}

function safeAnimate(
  el: HTMLElement,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  if (typeof el.animate !== "function") return null;
  try {
    return el.animate(keyframes, options);
  } catch {
    return null;
  }
}

export interface ModalAnimationContext {
  animation: ModalAnimationVariant;
  originEl?: HTMLElement | null | undefined;
}

/**
 * Ejecuta la física de entrada consciente de `originEl` inspirada en devand-ui / Stepbro.
 * Devuelve siempre un `cleanup()` determinista para llamar en `useEffect` al desmontar/cerrar.
 */
export function runModalOpenAnimation(
  dialogEl: HTMLDialogElement,
  surfaceEl: HTMLElement | null,
  ctx: ModalAnimationContext,
): () => void {
  const scale = getMotionScale();
  const target = surfaceEl ?? dialogEl;
  const originEl =
    ctx.originEl instanceof HTMLElement && ctx.originEl.isConnected ? ctx.originEl : null;

  if (scale === 0 || ctx.animation === "instant-kbd") {
    return () => {};
  }

  const animations: Animation[] = [];
  const tempNodes: HTMLElement[] = [];
  let rafId = 0;
  let restoreOverflow: string | null = null;

  const cleanup = () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    for (const anim of animations) {
      try {
        anim.cancel();
      } catch {
        // noop
      }
    }
    for (const node of tempNodes) node.remove();
    if (restoreOverflow !== null) {
      dialogEl.style.overflow = restoreOverflow;
      restoreOverflow = null;
    }
  };

  // sheet-slide usa transición nativa @starting-style en dialog.ev-dialog (evita doble translate 200%)
  if (ctx.animation === "sheet-slide") {
    return cleanup;
  }

  if (ctx.animation === "danger-pop") {
    const a = safeAnimate(
      dialogEl,
      [
        { opacity: 0, transform: "scale(0.94) translateY(6px)" },
        { opacity: 1, transform: "scale(1.015) translateY(0)", offset: 0.65 },
        { opacity: 1, transform: "scale(1) translateY(0)" },
      ],
      { duration: 240 * scale, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" },
    );
    if (a) animations.push(a);
    return cleanup;
  }

  if (ctx.animation === "flow-in-blur") {
    const a = safeAnimate(
      dialogEl,
      [
        { opacity: 0, transform: "translateY(10px) scale(0.96)", filter: "blur(9px)" },
        { opacity: 1, transform: "translateY(0) scale(1)", filter: "blur(0px)" },
      ],
      { duration: 280 * scale, easing: "cubic-bezier(0.25, 0.1, 0.25, 1)", fill: "backwards" },
    );
    if (a) animations.push(a);

    const children = target.querySelectorAll<HTMLElement>("[data-flow-item]");
    children.forEach((child, idx) => {
      const ca = safeAnimate(
        child,
        [
          { opacity: 0, transform: "translateY(8px)", filter: "blur(5px)" },
          { opacity: 1, transform: "translateY(0)", filter: "blur(0px)" },
        ],
        {
          duration: 240 * scale,
          delay: Math.min(idx * 34, 180) * scale,
          easing: "cubic-bezier(0.23, 1, 0.32, 1)",
          fill: "backwards",
        },
      );
      if (ca) animations.push(ca);
    });
    return cleanup;
  }

  if (ctx.animation === "flip-morph" && originEl) {
    const oRect = originEl.getBoundingClientRect();
    const tRect = dialogEl.getBoundingClientRect();
    if (oRect.width > 0 && tRect.width > 0) {
      const dx = oRect.left + oRect.width / 2 - (tRect.left + tRect.width / 2);
      const dy = oRect.top + oRect.height / 2 - (tRect.top + tRect.height / 2);
      const sx = Math.max(0.24, Math.min(0.92, oRect.width / tRect.width));
      const sy = Math.max(0.24, Math.min(0.92, oRect.height / tRect.height));
      const a = safeAnimate(
        dialogEl,
        [
          { opacity: 0.25, transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})` },
          { opacity: 1, transform: "translate3d(0, 0, 0) scale(1, 1)" },
        ],
        { duration: 300 * scale, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" },
      );
      if (a) animations.push(a);
      return cleanup;
    }
  }

  if (ctx.animation === "radial-origin") {
    const tRect = dialogEl.getBoundingClientRect();
    let mx = tRect.width / 2;
    let my = tRect.height / 2;
    if (originEl) {
      const oRect = originEl.getBoundingClientRect();
      if (oRect.width > 0) {
        mx = oRect.left + oRect.width / 2 - tRect.left;
        my = oRect.top + oRect.height / 2 - tRect.top;
        const dx = mx - tRect.width / 2;
        const dy = my - tRect.height / 2;
        const a = safeAnimate(
          dialogEl,
          [
            { opacity: 0.35, transform: `translate3d(${(dx * 0.35).toFixed(1)}px, ${(dy * 0.35).toFixed(1)}px, 0) scale(0.86)` },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          ],
          { duration: 280 * scale, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" },
        );
        if (a) animations.push(a);
      }
    }

    const veil = document.createElement("div");
    veil.setAttribute("aria-hidden", "true");
    veil.style.cssText =
      "position:absolute;inset:0;border-radius:inherit;pointer-events:none;z-index:20;";
    target.appendChild(veil);
    tempNodes.push(veil);

    const maxR =
      Math.max(
        Math.hypot(mx, my),
        Math.hypot(tRect.width - mx, my),
        Math.hypot(mx, tRect.height - my),
        Math.hypot(tRect.width - mx, tRect.height - my),
      ) * 1.4;
    const dur = 360 * scale;
    const startAt = performance.now();
    const bgColor = window.getComputedStyle(dialogEl).backgroundColor || "var(--ev-surface-lowest)";

    const tick = (now: number) => {
      const t = Math.min(1, (now - startAt) / Math.max(1, dur));
      const eased = 1 - (1 - t) * (1 - t);
      const pct = (eased * 100).toFixed(1);
      veil.style.background = `radial-gradient(${maxR.toFixed(0)}px at ${mx.toFixed(0)}px ${my.toFixed(0)}px, transparent 0%, ${bgColor} ${pct}%)`;
      veil.style.opacity = String((1 - eased).toFixed(2));
      if (t >= 1) {
        veil.remove();
        rafId = 0;
      } else {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return cleanup;
  }

  if (ctx.animation === "liquid-goo") {
    ensureLiquidGooFilter();
    const tRect = dialogEl.getBoundingClientRect();
    const oRect = originEl?.getBoundingClientRect();

    if (oRect && oRect.width > 0 && tRect.width > 0) {
      const dx = oRect.left + oRect.width / 2 - (tRect.left + tRect.width / 2);
      const dy = oRect.top + oRect.height / 2 - (tRect.top + tRect.height / 2);
      const sx = Math.max(0.28, Math.min(0.85, oRect.width / tRect.width));
      const sy = Math.max(0.28, Math.min(0.85, oRect.height / tRect.height));

      restoreOverflow = dialogEl.style.overflow;
      dialogEl.style.overflow = "hidden";

      const gooLayer = document.createElement("div");
      gooLayer.setAttribute("aria-hidden", "true");
      gooLayer.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:-1;filter:url(#${LIQUID_GOO_FILTER_ID});`;

      const blobA = document.createElement("div");
      blobA.style.cssText = `position:fixed;left:${oRect.left}px;top:${oRect.top}px;width:${oRect.width}px;height:${oRect.height}px;border-radius:9999px;background:var(--ev-primary);`;

      const blobB = document.createElement("div");
      blobB.style.cssText = `position:fixed;left:${tRect.left}px;top:${tRect.top}px;width:${tRect.width}px;height:${tRect.height}px;border-radius:32px;background:var(--ev-surface-lowest);`;

      gooLayer.append(blobA, blobB);
      dialogEl.appendChild(gooLayer);
      tempNodes.push(gooLayer);

      const ba = safeAnimate(blobA, [{ opacity: 0.9 }, { opacity: 0 }], {
        duration: 240 * scale,
        easing: "ease-out",
        fill: "forwards",
      });
      const bb = safeAnimate(
        blobB,
        [
          { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`, opacity: 0.95 },
          { transform: "translate3d(0, 0, 0) scale(1, 1)", opacity: 0 },
        ],
        { duration: 340 * scale, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "forwards" },
      );
      const mainAnim = safeAnimate(
        dialogEl,
        [
          { opacity: 0, transform: `translate3d(${(dx * 0.45).toFixed(1)}px, ${(dy * 0.45).toFixed(1)}px, 0) scale(0.9)`, filter: "blur(6px)" },
          { opacity: 1, transform: "translate3d(0, 0, 0) scale(1.01)", filter: "blur(0px)", offset: 0.78 },
          { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)", filter: "blur(0px)" },
        ],
        { duration: 340 * scale, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" },
      );
      if (ba) animations.push(ba);
      if (bb) animations.push(bb);
      const finishGoo = () => {
        gooLayer.remove();
        if (restoreOverflow !== null) {
          dialogEl.style.overflow = restoreOverflow;
          restoreOverflow = null;
        }
      };
      if (mainAnim) {
        animations.push(mainAnim);
        void mainAnim.finished.catch(() => {}).finally(finishGoo);
      } else {
        finishGoo();
      }
      return cleanup;
    }
  }

  // Default: spring-pop / fade-scale
  const a = safeAnimate(
    dialogEl,
    [
      { opacity: 0, transform: "scale(0.95) translateY(6px)" },
      { opacity: 1, transform: "scale(1) translateY(0)" },
    ],
    {
      duration: (ctx.animation === "spring-pop" ? 240 : 200) * scale,
      easing:
        ctx.animation === "spring-pop"
          ? "cubic-bezier(0.34, 1.4, 0.64, 1)"
          : "cubic-bezier(0.23, 1, 0.32, 1)",
      fill: "backwards",
    },
  );
  if (a) animations.push(a);
  return cleanup;
}

export async function runModalCloseAnimation(
  dialogEl: HTMLDialogElement,
  surfaceEl: HTMLElement | null,
  ctx: ModalAnimationContext,
): Promise<void> {
  const scale = getMotionScale();
  if (scale === 0 || ctx.animation === "instant-kbd") return;

  const target = surfaceEl ?? dialogEl;
  const originEl =
    ctx.originEl instanceof HTMLElement && ctx.originEl.isConnected ? ctx.originEl : null;

  let keyframes: Keyframe[] = [
    { opacity: 1, transform: "scale(1) translateY(0)" },
    { opacity: 0, transform: "scale(0.96) translateY(4px)" },
  ];

  if (ctx.animation === "sheet-slide") {
    keyframes = [
      { opacity: 1, transform: dialogEl.style.transform || "translate3d(0, 0, 0)" },
      { opacity: 0.4, transform: "translate3d(0, 100%, 0)" },
    ];
  } else if ((ctx.animation === "flip-morph" || ctx.animation === "liquid-goo") && originEl) {
    const oRect = originEl.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    if (oRect.width > 0 && tRect.width > 0) {
      const dx = (oRect.left + oRect.width / 2 - (tRect.left + tRect.width / 2)) * 0.45;
      const dy = (oRect.top + oRect.height / 2 - (tRect.top + tRect.height / 2)) * 0.45;
      keyframes = [
        { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
        { opacity: 0, transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(0.92)` },
      ];
    }
  }

  const anim = safeAnimate(dialogEl, keyframes, {
    duration: 155 * scale,
    easing: "cubic-bezier(0.23, 1, 0.32, 1)",
    fill: "forwards",
  });
  if (anim) {
    await anim.finished.catch(() => {});
    try {
      anim.cancel();
    } catch {
      // noop
    }
  }
}

/**
 * Hook React 19 para `anim.hover-tilt-glare` (inclinación 3D <= 4.5deg + reflejo especular).
 * Se activa únicamente en dispositivos `@media (hover: hover) and (pointer: fine)` y cuando hay motion.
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
