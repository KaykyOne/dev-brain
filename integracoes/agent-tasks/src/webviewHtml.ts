import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { ICONS } from './icons';

/**
 * Seletor de modelo compartilhado. Um <input list> filtra as sugestões pelo que já está digitado (com "opus" no campo,
 * só aparece "opus"), então não dá para ver os outros modelos. Aqui é um <select> com todos, e "Outro…" abre um campo
 * para digitar qualquer ID. Espera <select id="{id}Sel"> e <input id="{id}"> (o campo guarda o valor).
 */
const MODEL_PICKER_JS = `
  function modelPicker(id) {
    const sel = $(id + 'Sel'), inp = $(id), CUSTOM = '__custom__';
    const api = { options: [], onChange: null };
    const known = (v) => !v || api.options.some((o) => o.id === v);
    function sync() {
      const v = (inp.value || '').trim();
      sel.value = !v ? '' : known(v) ? v : CUSTOM;
      inp.hidden = sel.value !== CUSTOM;
    }
    function build() {
      const groups = [];
      for (const o of api.options) {
        let g = groups.find((x) => x.name === o.group);
        if (!g) { g = { name: o.group || 'Modelos', items: [] }; groups.push(g); }
        g.items.push(o);
      }
      sel.innerHTML = '<option value="">Padrão da CLI</option>' +
        groups.map((g) => '<optgroup label="' + esc(g.name) + '">' + g.items.map((o) =>
          '<option value="' + esc(o.id) + '" title="' + esc(o.description || '') + '">' + esc(o.label) + (o.label.toLowerCase() !== String(o.id).toLowerCase() ? '  ·  ' + esc(o.id) : '') + '</option>').join('') + '</optgroup>').join('') +
        '<option value="' + CUSTOM + '">Outro (digitar o ID)…</option>';
      sync();
    }
    sel.addEventListener('change', () => {
      if (sel.value === CUSTOM) { inp.hidden = false; if (known((inp.value || '').trim())) inp.value = ''; inp.focus(); }
      else { inp.value = sel.value; inp.hidden = true; }
      if (api.onChange) api.onChange();
    });
    api.setOptions = (list) => { api.options = list || []; build(); };
    api.setValue = (v) => { inp.value = v || ''; sync(); };
    api.value = () => (inp.value || '').trim();
    return api;
  }
  /** Opções a partir do que o host mandou (ou, na falta delas, da lista simples de IDs). */
  function modelOptions(m) {
    return (m && m.options) || ((m && m.suggestions) || []).map((id) => ({ id, label: id, group: 'Sugestões' }));
  }
`;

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
  ${MODEL_PICKER_JS}
  ${opts.script}
</script>
</body>
</html>`;
}
