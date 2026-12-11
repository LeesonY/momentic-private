import type { ElementHandle } from 'playwright';

/**
 * Controls inside a field that remove its value. A field's centre often falls
 * on one of them once it holds a value: the close icon of a selected tag, or
 * the clear icon that replaces the arrow while the pointer is over the field.
 */
const REMOVES_VALUE =
  '.el-tag__close, .el-input__clear, .el-select__clear, .icon-circle-close, .ant-select-clear, .ant-select-selection-item-remove, .ant-select-selection__choice__remove, .ant-select-selection__clear, .fc-icon-close';
/** Where such an icon may appear only after the pointer arrives. */
const MAY_REMOVE_VALUE = `${REMOVES_VALUE}, .el-input__suffix, .el-select__suffix, .ant-select-arrow`;

/**
 * Where to click a field to open it, when clicking its centre would clear it
 * instead. Null keeps the default centre click. A target that is itself a
 * close or clear control is left alone: removing the value is what was asked.
 */
export async function fieldClickPosition(
  handle: ElementHandle<SVGElement | HTMLElement>,
): Promise<{ x: number; y: number } | null> {
  try {
    await handle.scrollIntoViewIfNeeded({ timeout: 1000 });
    return await handle.evaluate(
      (element, { removes, mayRemove }) => {
        if (element.closest(removes)) return null;
        const root = element.getRootNode() as Document | ShadowRoot;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const y = rect.top + rect.height / 2;
        const hits = (x: number, selector: string) => {
          const part = root.elementFromPoint(x, y);
          if (!part || !element.contains(part)) return null;
          const control = part.closest(selector);
          return control !== null && element.contains(control);
        };
        if (hits(rect.left + rect.width / 2, removes) !== true) return null;
        for (const share of [0.3, 0.2, 0.1, 0.4, 0.04, 0.6, 0.7, 0.8]) {
          const x = rect.left + rect.width * share;
          // Playwright measures a position from inside the element's border.
          if (hits(x, mayRemove) === false)
            return {
              x: x - rect.left - element.clientLeft,
              y: y - rect.top - element.clientTop,
            };
        }
        return null;
      },
      { removes: REMOVES_VALUE, mayRemove: MAY_REMOVE_VALUE },
    );
  } catch {
    // A detached or moving field is reported by the click itself.
    return null;
  }
}
