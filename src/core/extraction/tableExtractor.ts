import type { DiagnosticsCollector } from '../model/diagnostics';
import type { InlineNode, TableAlignment, TableBlockNode, TableCellNode } from '../model/documentModel';

export class TableExtractor {
  public extract(
    tableEl: HTMLTableElement,
    extractInline: (el: Element) => InlineNode[],
    diagnostics: DiagnosticsCollector,
    messageId: string
  ): TableBlockNode {
    const theadRows = Array.from(tableEl.querySelectorAll<HTMLTableRowElement>('thead tr'));
    const tbodyRows = Array.from(tableEl.querySelectorAll<HTMLTableRowElement>('tbody tr'));

    let headerRowEl: HTMLTableRowElement | undefined = theadRows[0];
    let bodyRowEls: HTMLTableRowElement[] = tbodyRows;

    // Fallback when table omits <thead>/<tbody>
    if (!headerRowEl && bodyRowEls.length === 0) {
      const allRows = Array.from(tableEl.querySelectorAll<HTMLTableRowElement>('tr'));
      if (allRows.length > 0) {
        headerRowEl = allRows[0];
        bodyRowEls = allRows.slice(1);
      }
    } else if (!headerRowEl && bodyRowEls.length > 0) {
      const firstRowHasTh = bodyRowEls[0].querySelector('th') !== null;
      if (firstRowHasTh) {
        headerRowEl = bodyRowEls[0];
        bodyRowEls = bodyRowEls.slice(1);
      }
    }

    const headerCells = headerRowEl ? Array.from(headerRowEl.children).filter(isCell) : [];
    const headers: TableCellNode[] = headerCells.map((cell) => ({
      children: extractInline(cell),
    }));
    const alignments: TableAlignment[] = headerCells.map((cell) => this.detectAlignment(cell));

    const rows: TableCellNode[][] = [];
    let expectedCols = headers.length;
    let jaggedDetected = false;

    for (const rowEl of bodyRowEls) {
      const cells = Array.from(rowEl.children).filter(isCell);
      if (expectedCols === 0) {
        expectedCols = cells.length;
      }
      if (cells.length !== expectedCols) {
        jaggedDetected = true;
      }
      const normalizedCells: TableCellNode[] = cells.map((cell, idx) => {
        if (!alignments[idx]) {
          const cellAlign = this.detectAlignment(cell);
          if (cellAlign) alignments[idx] = cellAlign;
        }
        return { children: extractInline(cell) };
      });
      while (normalizedCells.length < expectedCols) {
        normalizedCells.push({ children: [] });
      }
      rows.push(normalizedCells);
    }

    // Ensure headers and alignments match column count if table had no header row
    if (headers.length === 0 && expectedCols > 0) {
      for (let i = 0; i < expectedCols; i++) {
        headers.push({ children: [{ type: 'text', value: `Column ${i + 1}` }] });
        if (!alignments[i]) alignments[i] = null;
      }
    }

    if (jaggedDetected) {
      diagnostics.warn(
        'TABLE_MALFORMED_CELLS',
        'Table contained rows with uneven column counts; padded missing cells to preserve alignment.',
        { messageId, elementType: 'table' }
      );
    }

    return {
      type: 'table',
      headers,
      alignments,
      rows,
    };
  }

  private detectAlignment(cell: Element): TableAlignment {
    const alignAttr = cell.getAttribute('align')?.toLowerCase();
    if (alignAttr === 'left' || alignAttr === 'center' || alignAttr === 'right') {
      return alignAttr;
    }
    const htmlCell = cell as HTMLElement;
    const inlineAlign = htmlCell.style?.textAlign?.toLowerCase();
    if (inlineAlign === 'left' || inlineAlign === 'center' || inlineAlign === 'right') {
      return inlineAlign;
    }
    if (cell.classList.contains('text-right')) return 'right';
    if (cell.classList.contains('text-center')) return 'center';
    if (cell.classList.contains('text-left')) return 'left';
    return null;
  }
}

function isCell(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return tag === 'th' || tag === 'td';
}
