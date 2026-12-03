// Closing a pop-up by clicking outside its frame. Nothing here reaches for the
// page: the functions are handed the dialog they are for, so node:test can
// test them with a stand-in.

/** Whether a point of the window (`clientX`, `clientY`) lies outside a frame (`left`, `top`, `right`, `bottom`). */
export function outsideFrame(rect, point) {
  return point.clientX < rect.left || point.clientX > rect.right || point.clientY < rect.top || point.clientY > rect.bottom;
}

/**
 * Closes a dialog the way the Escape key does: it is asked first ("cancel"),
 * so a dialog that may not be skipped stays, and one that waits for an answer
 * takes it as "no".
 */
export function dismiss(dialog) {
  if (typeof dialog.requestClose === 'function') dialog.requestClose();
  else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
}

/**
 * Makes a modal dialog close when the dimmed area around it is clicked.
 *
 * A click on that area is reported on the dialog element itself, at a point
 * outside its frame. Both the press and the release have to be out there:
 * someone who selects text in a field and lets go of the mouse outside the
 * frame does not mean to close anything. Clicks on what is inside the dialog
 * (also a list that drops out beyond its frame) are reported on that element
 * and never close it.
 */
export function closeOnOutsideClick(dialog, close = dismiss) {
  let pressedOutside = false;
  const outside = (event) => event.target === dialog && outsideFrame(dialog.getBoundingClientRect(), event);
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = outside(event);
  });
  dialog.addEventListener('click', (event) => {
    const meant = pressedOutside && outside(event);
    pressedOutside = false;
    if (meant) close(dialog);
  });
}
