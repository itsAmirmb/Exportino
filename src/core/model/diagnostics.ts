export type DiagnosticSeverity = 'info' | 'warning' | 'error';

export type DiagnosticCode =
  | 'IMAGE_UNAVAILABLE'
  | 'IMAGE_CORS_FALLBACK'
  | 'IMAGE_HASH_MISMATCH'
  | 'MATH_FALLBACK_USED'
  | 'MATH_EMPTY_SOURCE'
  | 'DIAGRAM_STATIC_FALLBACK'
  | 'DIAGRAM_UNAVAILABLE'
  | 'CHART_CANVAS_TAINTED'
  | 'CHART_STATIC_FALLBACK'
  | 'TABLE_MALFORMED_CELLS'
  | 'MESSAGE_PARTIALLY_EXTRACTED'
  | 'MESSAGE_MISSING_FROM_DOM'
  | 'ORGANIZATION_NEUTRAL_FALLBACK'
  | 'LINK_UNRESOLVED'
  | 'COLLECTION_DUPLICATE_SKIPPED'
  | 'MERGE_ASSET_MISSING'
  | 'MERGE_UNRELATED_SOURCES_PRESERVED';

export interface DiagnosticItem {
  id: string;
  severity: DiagnosticSeverity;
  code: DiagnosticCode;
  message: string;
  messageId?: string;
  elementType?: string;
  detail?: string;
}

export class DiagnosticsCollector {
  private items: DiagnosticItem[] = [];
  private seq = 0;

  public add(
    severity: DiagnosticSeverity,
    code: DiagnosticCode,
    message: string,
    context?: { messageId?: string; elementType?: string; detail?: string }
  ): DiagnosticItem {
    this.seq += 1;
    const item: DiagnosticItem = {
      id: `diag-${String(this.seq).padStart(3, '0')}`,
      severity,
      code,
      message,
      messageId: context?.messageId,
      elementType: context?.elementType,
      detail: context?.detail,
    };
    this.items.push(item);
    return item;
  }

  public info(
    code: DiagnosticCode,
    message: string,
    context?: { messageId?: string; elementType?: string; detail?: string }
  ): DiagnosticItem {
    return this.add('info', code, message, context);
  }

  public warn(
    code: DiagnosticCode,
    message: string,
    context?: { messageId?: string; elementType?: string; detail?: string }
  ): DiagnosticItem {
    return this.add('warning', code, message, context);
  }

  public error(
    code: DiagnosticCode,
    message: string,
    context?: { messageId?: string; elementType?: string; detail?: string }
  ): DiagnosticItem {
    return this.add('error', code, message, context);
  }

  public getAll(): DiagnosticItem[] {
    return [...this.items];
  }

  public hasWarningsOrErrors(): boolean {
    return this.items.some((i) => i.severity === 'warning' || i.severity === 'error');
  }
}
