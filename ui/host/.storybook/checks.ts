export function visuallyHidden(element: Element, root: HTMLElement) {
  for (
    let ancestor: Element | null = element;
    ancestor && root.contains(ancestor);
    ancestor = ancestor.parentElement
  ) {
    const style = getComputedStyle(ancestor);
    if (
      style.clipPath === "inset(50%)" ||
      /rect\(0px[, ]+0px[, ]+0px[, ]+0px\)/.test(style.clip) ||
      ((style.position === "absolute" || style.position === "fixed") &&
        ancestor.getBoundingClientRect().width <= 1 &&
        ancestor.getBoundingClientRect().height <= 1 &&
        /(hidden|clip)/.test(style.overflowX + style.overflowY))
    )
      return true;
  }
  return false;
}
