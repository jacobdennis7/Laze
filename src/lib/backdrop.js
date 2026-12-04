// A modal is a card inside a full-screen layer. That layer sits above the dim
// scrim, so the scrim's own click handler never fires — tapping "outside" did
// nothing, and the ✕ was the only way out. Spread these props on the layer to
// close on a tap of the empty area around the card.
//
// The press must also START on the empty area: dragging to select text in a
// field and letting go outside the card ends in a click on the layer, and
// that must not throw the modal away.
let pressedBackdrop = false;

export function backdrop(onClose) {
  return {
    onPointerDown: (e) => { pressedBackdrop = e.target === e.currentTarget; },
    onClick: (e) => {
      const hit = pressedBackdrop && e.target === e.currentTarget;
      pressedBackdrop = false;
      if (hit) onClose();
    },
  };
}
