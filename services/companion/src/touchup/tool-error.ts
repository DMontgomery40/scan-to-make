import type {PrinterMcpClient} from '@scan-to-make/printer-handoff';

type ToolResult = Awaited<ReturnType<PrinterMcpClient['callTool']>>;

/** The tool's own words for a failed call (toolResultText refuses error results by design). */
export function toolErrorText(result: ToolResult): string {
  return (result.content ?? []).flatMap(item => item.type === 'text' ? [item.text] : []).join(' ').trim() || 'no details';
}
