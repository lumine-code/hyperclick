// Chromium's caretRangeFromPoint searches the document on every hit. For
// repeated moves inside one simple word we only need a yes/no answer. Keep
// the DOM range live so pane moves and font changes move its bounds too.
// Near either edge, or when the screen projection is ambiguous, ask the
// editor for the exact caret position as usual.
function wordInterior(editor, element, word) {
  const length = word.end.column - word.start.column;
  if (length < 3 || word.start.row !== word.end.row) return;
  const view = element.getComponent();
  const { start, end } = editor.screenRangeForBufferRange(word);
  if (start.row !== end.row || end.column - start.column !== length) return;
  const line = view.renderedScreenLineForRow?.(start.row);
  if (
    !line ||
    line.startScreenColumn != null ||
    line.lineText.length > 4096 ||
    !/^[ -~]+$/.test(line.lineText)
  )
    return;
  const nodes = view.lineComponentForRow?.(start.row)?.textNodes;
  if (!nodes || nodes.length > 128) return;
  let offset = start.column;
  for (const node of nodes) {
    if (offset >= node.length) {
      offset -= node.length;
      continue;
    }
    if (offset + length > node.length) return;
    const region = element.ownerDocument.createRange();
    region.setStart(node, offset);
    // The right half of the last glyph can map to the next word.
    region.setEnd(node, offset + length - 1);
    return ({ target, clientX, clientY }) => {
      if (
        target !== node.parentElement ||
        !node.isConnected ||
        region.startContainer !== node ||
        region.endContainer !== node ||
        region.startOffset !== offset ||
        region.endOffset !== offset + length - 1 ||
        view.renderedScreenLineForRow(start.row) !== line
      )
        return false;
      const rect = region.getBoundingClientRect();
      return (
        clientX > rect.left && clientX < rect.right && clientY > rect.top && clientY < rect.bottom
      );
    };
  }
}

module.exports = { wordInterior };
