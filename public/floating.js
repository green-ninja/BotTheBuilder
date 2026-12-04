// Where a menu or a popover goes on the page. No DOM here: app.js measures and
// places, node:test tests the arithmetic.

const within = (value, least, most) => Math.max(least, Math.min(value, Math.max(least, most)));

/**
 * The top left corner for something of `size` ({ width, height }) that opens
 * at a point of the window (a right-click): at the point, moved as far as it
 * takes to stay `margin` pixels inside the `viewport` ({ width, height }).
 */
export function placeAt(point, size, viewport, margin = 8) {
  return {
    left: within(Math.round(point.x), margin, viewport.width - size.width - margin),
    top: within(Math.round(point.y), margin, viewport.height - size.height - margin),
  };
}

/**
 * The top left corner for something of `size` that opens from a button whose
 * frame is `anchor` ({ left, right, top, bottom }): centred under it, `gap`
 * pixels away; above it where there is no room below but there is above; and
 * in any case inside the viewport.
 */
export function placeUnder(anchor, size, viewport, gap = 8, margin = 8) {
  const below = anchor.bottom + gap;
  const above = anchor.top - gap - size.height;
  const fitsBelow = below + size.height + margin <= viewport.height;
  return {
    left: within(Math.round((anchor.left + anchor.right) / 2 - size.width / 2), margin, viewport.width - size.width - margin),
    top: within(Math.round(fitsBelow || above < margin ? below : above), margin, viewport.height - size.height - margin),
  };
}
