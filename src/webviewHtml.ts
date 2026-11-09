import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ICONS } from './icons';

export function mediaRoot(extUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(extUri, 'media');
}

/** Página base das webviews: CSS shadcn compartilhado, fontes Geist e ícones lucide. */
export function page(opts: {
  webview: vscode.Webview;
  extUri: vscode.Uri;
  title: string;
  css?: string;
  body: string;
  script: string;
}): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const ui = opts.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot(opts.extUri), 'ui.css'));
  const csp = [
    "default-src 'none'",
    `style-src ${opts.webview.cspSource} 'unsafe-inline'`,
    `font-src ${opts.webview.cspSource}`,
    `img-src ${opts.webview.cspSource} data:`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${opts.title.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))}</title>
<link rel="stylesheet" href="${ui}">
<style>${opts.css ?? ''}</style>
</head>
<body>
${opts.body}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const ICONS = ${JSON.stringify(ICONS)};
  const icon = (n, cls = '') => '<svg class="icon ' + cls + '" viewBox="0 0 24 24" aria-hidden="true">' + ICONS[n] + '</svg>';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (id) => document.getElementById(id);
  ${opts.script}
</script>
</body>
</html>`;
}
