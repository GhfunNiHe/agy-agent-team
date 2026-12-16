/**
 * UTF-16 slices that never leave half of a surrogate pair at either boundary.
 *
 * This is the same O(1) code-unit view as String.prototype.slice(); it only
 * moves an unsafe boundary inward by one code unit, so no full-string copy is
 * needed and the caller's length budget is preserved (never exceeded).
 */
export function sliceSurrogateSafe(value: string, start: number, end: number = value.length): string {
  const length = value.length;
  let from = sliceIndex(start, length);
  let to = sliceIndex(end, length);
  if (to <= from) return "";
  if (from > 0 && from < length) {
    const unit = value.charCodeAt(from);
    const previous = value.charCodeAt(from - 1);
    if (unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) from += 1;
  }
  if (to > 0 && to < length) {
    const previous = value.charCodeAt(to - 1);
    const unit = value.charCodeAt(to);
    if (previous >= 0xd800 && previous <= 0xdbff && unit >= 0xdc00 && unit <= 0xdfff) to -= 1;
  }
  return to <= from ? "" : value.slice(from, to);
}

function sliceIndex(index: number, length: number): number {
  if (Number.isNaN(index)) return 0;
  const integer = Math.trunc(index);
  if (integer < 0) return Math.max(length + integer, 0);
  return Math.min(integer, length);
}
