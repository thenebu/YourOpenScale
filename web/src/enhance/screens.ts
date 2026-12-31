/** Scale screen editor in the person dialog: arrows and drag reorder the shown
 * screens, ticking moves a row between the shown and the extra list. Checked
 * boxes submit in list order, so the order can be set before saving. */
export function initScreens(): void {
  document.addEventListener("click", (event) => {
    const move = (event.target as Element | null)?.closest<HTMLElement>("[data-move-screen]");
    const row = move?.closest("li");
    if (!move || !row) return;
    const up = move.dataset.moveScreen === "up";
    const other = up ? row.previousElementSibling : row.nextElementSibling;
    if (!other || other.classList.contains("screen-fixed")) return;
    if (up) other.before(row);
    else other.after(row);
    move.focus(); // Moving the row drops keyboard focus.
  });

  document.addEventListener("change", (event) => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") return;
    const order = box.closest(".screen-order");
    const row = box.closest("li");
    const shown = order?.querySelector("ol.screen-list");
    const more = order?.querySelector<HTMLElement>(".screen-more");
    const extra = more?.querySelector("ul.screen-list");
    if (!row || !shown || !more || !extra) return;
    (box.checked ? shown : extra).append(row);
    more.hidden = !extra.children.length;
    box.focus();
  });

  // Drag by the handle; works with mouse, pen and touch.
  document.addEventListener("pointerdown", (event) => {
    const row = (event.target as Element | null)?.closest("[data-drag-screen]")?.closest("li");
    const list = row?.closest("ol.screen-list");
    if (!row || !list || event.button !== 0) return;
    event.preventDefault();
    row.classList.add("screen-dragging");
    const drag = (move: PointerEvent): void => {
      if (move.pointerId !== event.pointerId) return;
      if (!move.buttons) return drop(move); // Released outside the page.
      for (const other of list.children) {
        if (other === row || other.classList.contains("screen-fixed")) continue;
        const box = other.getBoundingClientRect();
        if (move.clientY < box.top || move.clientY > box.bottom) continue;
        if (move.clientY < box.top + box.height / 2) other.before(row);
        else other.after(row);
        return;
      }
    };
    const drop = (end: PointerEvent): void => {
      if (end.pointerId !== event.pointerId) return;
      row.classList.remove("screen-dragging");
      document.removeEventListener("pointermove", drag);
      document.removeEventListener("pointerup", drop);
      document.removeEventListener("pointercancel", drop);
    };
    // On the document: moving the row in the DOM drops pointer capture.
    document.addEventListener("pointermove", drag);
    document.addEventListener("pointerup", drop);
    document.addEventListener("pointercancel", drop);
  });
}
