/**
 * Gear glyph for the SSH panel's settings button (v0.7.6).
 *
 * Outline style with `currentColor`, same props contract as the other plugin
 * icons ({ size, className }): the button's own colour drives the glyph so it
 * stays legible on both Sidebar themes and on top of an ownership fill.
 */
import * as React from "react";

export function IconSettings16({ size = 14, className }) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="2.3" />
      <path d="M8 1.6v2.1M8 12.3v2.1M1.6 8h2.1M12.3 8h2.1M3.5 3.5l1.5 1.5M11 11l1.5 1.5M12.5 3.5L11 5M5 11l-1.5 1.5" />
    </svg>
  );
}