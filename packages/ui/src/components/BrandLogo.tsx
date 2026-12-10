import type { SVGProps } from "react";
import { cn } from "../utils/cn";
import {
  BRAND_MARK_PATH_D,
  BrandCoreLogo,
  WORDMARK_TEXT_D,
  type BrandCoreVariant,
  type BrandLogoSize,
  type BrandLogoTone,
} from "./BrandMark";

export type { BrandLogoSize, BrandLogoTone };
export type BrandLogoVariant = BrandCoreVariant | "studio" | "staff" | "powered-by";

export interface BrandLogoProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  /** Lockup layout: horizontal, stacked, wordmark, standalone 100×64 mark, sub-brands (studio/staff) or white-label powered-by. */
  variant?: BrandLogoVariant | undefined;
  /** `auto` renders hollow mark in `currentColor` + extracted Signal Green `.now` dot; `mono` is 1-ink `currentColor`; `signal` renders the mark in Signal Green. */
  tone?: BrandLogoTone | undefined;
  /** Tokenized `rem` height scale (preserves exact 100:64 ratio across all sizes). Override freely via `className`. */
  size?: BrandLogoSize | undefined;
  /** Accessible brand name when standalone (`decorative` is false). */
  label?: string | undefined;
  /** Set true when the enclosing link or heading already supplies the accessible name. */
  decorative?: boolean | undefined;
}

// Official sub-brand glyphs frozen in docs/brand/assets/svg/eventos-{studio,staff,powered-by}-*.svg
const STUDIO_TAG_D =
  "M5.81 16.32L5.81 16.32Q4.03 16.32 2.77 15.64Q1.52 14.96 0.83 13.71Q0.13 12.45 0 10.69L0 10.69L3.12 10.54Q3.28 11.53 3.65 12.21Q4.03 12.89 4.6 13.22Q5.17 13.55 5.96 13.55L5.96 13.55Q6.67 13.55 7.16 13.35Q7.66 13.16 7.92 12.77Q8.18 12.39 8.18 11.84L8.18 11.84Q8.18 11.22 7.9 10.78Q7.61 10.34 6.9 9.98Q6.18 9.61 4.88 9.28L4.88 9.28Q3.32 8.84 2.3 8.29Q1.28 7.74 0.79 6.89Q0.31 6.03 0.31 4.73L0.31 4.73Q0.31 3.3 0.94 2.23Q1.56 1.17 2.76 0.58Q3.96 0 5.68 0L5.68 0Q7.35 0 8.54 0.62Q9.72 1.23 10.4 2.4Q11.07 3.56 11.18 5.24L11.18 5.24L8.01 5.39Q7.9 4.58 7.59 3.98Q7.28 3.39 6.76 3.08Q6.25 2.77 5.54 2.77L5.54 2.77Q4.6 2.77 4.04 3.25Q3.48 3.72 3.48 4.53L3.48 4.53Q3.48 5.1 3.75 5.5Q4.03 5.9 4.72 6.2Q5.41 6.51 6.62 6.86L6.62 6.86Q8.4 7.33 9.44 8Q10.47 8.67 10.91 9.57Q11.35 10.47 11.35 11.7L11.35 11.7Q11.35 13.11 10.69 14.15Q10.03 15.18 8.79 15.75Q7.55 16.32 5.81 16.32 M23.08 15.97L19.95 15.97L19.95 3.17L15.8 3.17L15.8 0.35L27.24 0.35L27.24 3.17L23.08 3.17L23.08 15.97 M37.36 16.32L37.36 16.32Q34.78 16.32 33.36 14.84Q31.94 13.35 31.94 10.56L31.94 10.56L31.94 0.33L35.07 0.33L35.07 10.82Q35.07 12.14 35.66 12.85Q36.26 13.55 37.36 13.55L37.36 13.55Q38.46 13.55 39.05 12.85Q39.64 12.14 39.64 10.82L39.64 10.82L39.64 0.33L42.77 0.33L42.77 10.56Q42.77 13.35 41.35 14.84Q39.93 16.32 37.36 16.32 M52.12 15.97L48.09 15.97L48.09 0.35L52.12 0.35Q54.32 0.35 55.87 1.25Q57.42 2.16 58.26 3.9Q59.09 5.65 59.09 8.16L59.09 8.16Q59.09 10.67 58.26 12.41Q57.42 14.15 55.87 15.06Q54.32 15.97 52.12 15.97L52.12 15.97M51.24 3.17L51.24 13.16L52.14 13.16Q53.97 13.16 54.92 11.91Q55.88 10.67 55.88 8.16L55.88 8.16Q55.88 5.68 54.92 4.42Q53.97 3.17 52.14 3.17L52.14 3.17L51.24 3.17 M74.01 15.97L64.06 15.97L64.06 13.16L67.47 13.16L67.47 3.17L64.06 3.17L64.06 0.35L74.01 0.35L74.01 3.17L70.6 3.17L70.6 13.16L74.01 13.16L74.01 15.97 M84.88 16.32L84.88 16.32Q82.98 16.32 81.68 15.38Q80.37 14.43 79.67 12.62Q78.98 10.8 78.98 8.18L78.98 8.18Q78.98 5.57 79.67 3.74Q80.37 1.91 81.68 0.96Q82.98 0 84.88 0L84.88 0Q86.77 0 88.09 0.96Q89.41 1.91 90.09 3.74Q90.77 5.57 90.77 8.18L90.77 8.18Q90.77 10.8 90.09 12.62Q89.41 14.43 88.09 15.38Q86.77 16.32 84.88 16.32M84.88 13.55L84.88 13.55Q85.76 13.55 86.35 12.99Q86.94 12.43 87.25 11.24Q87.56 10.05 87.56 8.18L87.56 8.18Q87.56 6.31 87.25 5.12Q86.94 3.92 86.35 3.34Q85.76 2.77 84.88 2.77L84.88 2.77Q84.02 2.77 83.41 3.34Q82.81 3.92 82.5 5.12Q82.19 6.31 82.19 8.18L82.19 8.18Q82.19 10.05 82.5 11.24Q82.81 12.43 83.41 12.99Q84.02 13.55 84.88 13.55";

const STAFF_TAG_D =
  "M5.81 16.32L5.81 16.32Q4.03 16.32 2.77 15.64Q1.52 14.96 0.83 13.71Q0.13 12.45 0 10.69L0 10.69L3.12 10.54Q3.28 11.53 3.65 12.21Q4.03 12.89 4.6 13.22Q5.17 13.55 5.96 13.55L5.96 13.55Q6.67 13.55 7.16 13.35Q7.66 13.16 7.92 12.77Q8.18 12.39 8.18 11.84L8.18 11.84Q8.18 11.22 7.9 10.78Q7.61 10.34 6.9 9.98Q6.18 9.61 4.88 9.28L4.88 9.28Q3.32 8.84 2.3 8.29Q1.28 7.74 0.79 6.89Q0.31 6.03 0.31 4.73L0.31 4.73Q0.31 3.3 0.94 2.23Q1.56 1.17 2.76 0.58Q3.96 0 5.68 0L5.68 0Q7.35 0 8.54 0.62Q9.72 1.23 10.4 2.4Q11.07 3.56 11.18 5.24L11.18 5.24L8.01 5.39Q7.9 4.58 7.59 3.98Q7.28 3.39 6.76 3.08Q6.25 2.77 5.54 2.77L5.54 2.77Q4.6 2.77 4.04 3.25Q3.48 3.72 3.48 4.53L3.48 4.53Q3.48 5.1 3.75 5.5Q4.03 5.9 4.72 6.2Q5.41 6.51 6.62 6.86L6.62 6.86Q8.4 7.33 9.44 8Q10.47 8.67 10.91 9.57Q11.35 10.47 11.35 11.7L11.35 11.7Q11.35 13.11 10.69 14.15Q10.03 15.18 8.79 15.75Q7.55 16.32 5.81 16.32 M23.08 15.97L19.95 15.97L19.95 3.17L15.8 3.17L15.8 0.35L27.24 0.35L27.24 3.17L23.08 3.17L23.08 15.97 M34.32 15.97L31.17 15.97L35.44 0.35L39.27 0.35L43.54 15.97L40.39 15.97L37.36 4.14L34.32 15.97M40.66 12.65L34.06 12.65L34.85 9.92L39.86 9.92L40.66 12.65 M51.79 15.97L48.66 15.97L48.66 0.35L58.61 0.35L58.61 3.17L50.53 3.17L51.79 1.89L51.79 6.95L58.21 6.95L58.21 9.7L51.79 9.7L51.79 15.97 M67.63 15.97L64.5 15.97L64.5 0.35L74.45 0.35L74.45 3.17L66.37 3.17L67.63 1.89L67.63 6.95L74.05 6.95L74.05 9.7L67.63 9.7L67.63 15.97";

const POWERED_BY_D =
  "M2.88 10.16L1.15 10.16L1.15 0.22L4.3 0.22Q5.32 0.22 6.1 0.62Q6.89 1.01 7.32 1.71Q7.76 2.41 7.76 3.37L7.76 3.37Q7.76 4.33 7.32 5.03Q6.89 5.73 6.1 6.11Q5.32 6.5 4.3 6.5L4.3 6.5L2.88 6.5L2.88 10.16M2.88 1.82L2.88 4.91L4.12 4.91Q5.05 4.91 5.51 4.51Q5.96 4.12 5.96 3.37L5.96 3.37Q5.96 2.6 5.51 2.21Q5.05 1.82 4.12 1.82L4.12 1.82L2.88 1.82 M14.28 10.39L14.28 10.39Q13.09 10.39 12.26 9.79Q11.42 9.18 10.99 8.02Q10.56 6.86 10.56 5.21L10.56 5.21Q10.56 3.53 10.99 2.37Q11.42 1.2 12.26 0.6Q13.09 0 14.28 0L14.28 0Q15.47 0 16.3 0.6Q17.14 1.2 17.57 2.37Q18 3.53 18 5.21L18 5.21Q18 6.86 17.57 8.02Q17.14 9.18 16.3 9.79Q15.47 10.39 14.28 10.39M14.28 8.82L14.28 8.82Q14.91 8.82 15.34 8.43Q15.78 8.04 16 7.23Q16.21 6.43 16.21 5.21L16.21 5.21Q16.21 3.99 16 3.18Q15.78 2.37 15.34 1.97Q14.91 1.57 14.28 1.57L14.28 1.57Q13.65 1.57 13.22 1.97Q12.78 2.37 12.57 3.18Q12.35 3.99 12.35 5.21L12.35 5.21Q12.35 6.43 12.57 7.23Q12.78 8.04 13.22 8.43Q13.65 8.82 14.28 8.82 M23.58 10.16L21.57 10.16L20.52 0.22L22.2 0.22L22.92 8.46L22.75 8.46L23.72 1.34L25 1.34L25.97 8.46L25.8 8.46L26.52 0.22L28.2 0.22L27.15 10.16L25.14 10.16L24.19 3.44L24.53 3.44L23.58 10.16 M37.72 10.16L31.44 10.16L31.44 0.22L37.6 0.22L37.6 1.82L33.18 1.82L33.18 4.41L37.44 4.41L37.44 5.95L33.18 5.95L33.18 8.57L37.72 8.57L37.72 10.16 M42.95 10.16L41.22 10.16L41.22 0.22L44.37 0.22Q45.96 0.22 46.87 1.02Q47.78 1.82 47.78 3.21L47.78 3.21Q47.78 3.92 47.47 4.47Q47.15 5.01 46.63 5.33Q46.12 5.64 45.5 5.68L45.5 5.68L45.44 5.5Q46.52 5.54 47.05 5.97Q47.59 6.4 47.67 7.36L47.67 7.36L47.91 10.16L46.17 10.16L45.96 7.77Q45.92 7.24 45.76 6.94Q45.6 6.65 45.27 6.54Q44.94 6.43 44.37 6.43L44.37 6.43L42.95 6.43L42.95 10.16M42.95 1.82L42.95 4.83L44.32 4.83Q45.14 4.83 45.56 4.44Q45.99 4.05 45.99 3.32L45.99 3.32Q45.99 2.59 45.56 2.2Q45.14 1.82 44.32 1.82L44.32 1.82L42.95 1.82 M57.88 10.16L51.6 10.16L51.6 0.22L57.76 0.22L57.76 1.82L53.34 1.82L53.34 4.41L57.6 4.41L57.6 5.95L53.34 5.95L53.34 8.57L57.88 8.57L57.88 10.16 M64.02 10.16L61.54 10.16L61.54 0.22L64.02 0.22Q65.38 0.22 66.37 0.8Q67.35 1.39 67.88 2.5Q68.4 3.61 68.4 5.21L68.4 5.21Q68.4 6.8 67.88 7.91Q67.35 9.02 66.37 9.59Q65.38 10.16 64.02 10.16L64.02 10.16M63.27 1.82L63.27 8.57L64.02 8.57Q65.27 8.57 65.94 7.73Q66.61 6.89 66.61 5.21L66.61 5.21Q66.61 3.51 65.94 2.67Q65.27 1.82 64.02 1.82L64.02 1.82L63.27 1.82  M84.99 10.16L81.7 10.16L81.7 0.22L84.67 0.22Q86.32 0.22 87.19 0.92Q88.06 1.61 88.06 2.91L88.06 2.91Q88.06 3.51 87.79 4Q87.51 4.48 86.98 4.77Q86.44 5.05 85.65 5.1L85.65 5.1L85.65 5Q86.6 5.03 87.23 5.33Q87.85 5.64 88.17 6.18Q88.48 6.72 88.48 7.42L88.48 7.42Q88.48 8.75 87.57 9.46Q86.66 10.16 84.99 10.16L84.99 10.16M83.43 5.89L83.43 8.6L84.99 8.6Q85.86 8.58 86.28 8.24Q86.69 7.9 86.69 7.28L86.69 7.28Q86.69 6.62 86.26 6.26Q85.83 5.89 84.99 5.89L84.99 5.89L83.43 5.89M83.43 1.79L83.43 4.35L84.67 4.35Q85.5 4.35 85.88 4.02Q86.27 3.68 86.27 3.07L86.27 3.07Q86.27 2.45 85.88 2.12Q85.5 1.79 84.67 1.79L84.67 1.79L83.43 1.79 M95.79 10.16L94.07 10.16L94.07 6.05L91.2 0.22L93.07 0.22L94.92 4.27L96.77 0.22L98.64 0.22L95.79 6.05L95.79 10.16";

type SubBrandVariant = "studio" | "staff" | "powered-by";

const SUB_SIZE_CLASSES: Record<SubBrandVariant, Record<BrandLogoSize, string>> = {
  studio: { sm: "h-6 w-auto", md: "h-7.5 w-auto", lg: "h-9.5 w-auto" },
  staff: { sm: "h-6 w-auto", md: "h-7.5 w-auto", lg: "h-9.5 w-auto" },
  "powered-by": { sm: "h-5.5 w-auto", md: "h-7 w-auto", lg: "h-8.5 w-auto" },
};

const SUB_VIEWBOX: Record<SubBrandVariant, string> = {
  studio: "0 0 728.5 80",
  staff: "0 0 712.18 80",
  "powered-by": "0 0 334 40",
};

const SUB_LABELS: Record<SubBrandVariant, string> = {
  studio: "eventos.now STUDIO",
  staff: "eventos.now STAFF",
  "powered-by": "Powered by eventos.now",
};

export function BrandLogo({
  variant = "horizontal",
  tone = "auto",
  size = "md",
  label,
  decorative = false,
  className,
  ...rest
}: BrandLogoProps) {
  if (
    variant === "horizontal" ||
    variant === "stacked" ||
    variant === "wordmark" ||
    variant === "mark"
  ) {
    return (
      <BrandCoreLogo
        variant={variant}
        tone={tone}
        size={size}
        label={label}
        decorative={decorative}
        className={className}
        {...rest}
      />
    );
  }

  const signalFill = "var(--ev-brand-signal, #00c853)";
  const markFill = tone === "signal" ? signalFill : "currentColor";
  const dotFill = tone === "mono" ? "currentColor" : signalFill;
  const resolvedLabel = label ?? SUB_LABELS[variant];

  const horizontalCore = (
    <>
      <g transform="translate(6 8)">
        <path d={BRAND_MARK_PATH_D} fill={markFill} />
      </g>
      <g transform="translate(130 15.42)">
        <path d={WORDMARK_TEXT_D} fill="currentColor" />
        <rect x="281.34" y="27" width="13.6" height="13.6" rx="2.99" fill={dotFill} />
      </g>
    </>
  );

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={SUB_VIEWBOX[variant]}
      fill="none"
      focusable="false"
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : resolvedLabel}
      aria-hidden={decorative ? "true" : undefined}
      className={cn("inline-block max-w-full shrink-0 select-none", SUB_SIZE_CLASSES[variant][size], className)}
      {...rest}
    >
      {variant === "studio" ? (
        <>
          {horizontalCore}
          <rect
            x="593.73"
            y="19"
            width="126.77"
            height="42"
            rx="10"
            fill="var(--ev-surface)"
            stroke="var(--ev-outline-strong)"
            strokeWidth="1.5"
          />
          <g transform="translate(611.73 31.84)">
            <path d={STUDIO_TAG_D} fill="currentColor" />
          </g>
        </>
      ) : null}

      {variant === "staff" ? (
        <>
          {horizontalCore}
          <rect x="593.73" y="19" width="110.45" height="42" rx="10" fill={dotFill} />
          <g transform="translate(611.73 31.84)">
            <path d={STAFF_TAG_D} fill="var(--ev-obsidian, #070708)" />
          </g>
        </>
      ) : null}

      {variant === "powered-by" ? (
        <>
          <g transform="translate(12 14.81)">
            <path d={POWERED_BY_D} fill="var(--ev-muted, #8d919c)" />
          </g>
          <g transform="translate(124.64 6.4) scale(0.34)">{horizontalCore}</g>
        </>
      ) : null}
    </svg>
  );
}
