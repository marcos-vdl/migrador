// Notas da release do GitHub chegam em HTML (ou numa lista de HTMLs).
// Viram texto simples para a janela de atualização, que nunca mostra HTML.
function notasEmTexto(notas) {
  if (!notas) return '';
  const html = Array.isArray(notas) ? notas.map(n => (n && n.note) || '').join('\n') : String(notas);
  return html
    .replace(/<\/(p|li|h\d)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 2000);
}

module.exports = { notasEmTexto };
