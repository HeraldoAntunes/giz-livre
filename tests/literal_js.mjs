// Valor do teste como literal de JavaScript, para montar a expressão que a página de teste avalia (Runtime.evaluate).
// JSON.stringify sozinho já dá um literal válido; este passo troca também <, >, / e os separadores de linha U+2028 e
// U+2029 por \uXXXX, como pede o CodeQL (js/bad-code-sanitization). Triagem de 25/11/2026: os valores vêm do próprio
// teste, nunca de fora, e estes arquivos não vão para o programa.
const PERIGOSOS = { '<': '\\u003C', '>': '\\u003E', '/': '\\u002F', '\b': '\\b', '\f': '\\f', '\n': '\\n',
  '\r': '\\r', '\t': '\\t', '\0': '\\0', '\u2028': '\\u2028', '\u2029': '\\u2029' };

export function literalJs(valor) {
  const json = JSON.stringify(valor);
  if (json === undefined) return 'undefined';
  // a barra invertida fica como está: ela já é o escape que o JSON.stringify pôs; os controles ele já escapa
  return json.replace(/[<>/\b\f\n\r\t\0\u2028\u2029]/g, c => PERIGOSOS[c]);
}
