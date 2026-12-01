// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// 01/12/2026: no PC do professor, a PRIMEIRA abertura de um quadro que a IA acabou de criar com importar_arquivo dava
// "Não foi possível desenhar o PDF do agente de IA: Failed to fetch"; a segunda dava certo. Este teste refaz o fluxo de
// verdade, sem janela: a galeria aberta (como o professor), o conector MCP de verdade importa PDFs sintéticos e a página
// abre cada quadro logo em seguida. Anota cada pedido que falhou na rede e o aviso que apareceu.
// Causa achada: em HTTP/1.0, cada envio de página abria uma conexão e o servidor a fechava, deixando centenas de pares de
// portas em TIME_WAIT do lado dele; uma conexão nova que caía numa dessas portas não passava (ERR_CONNECTION_TIMED_OUT).
// Correção: HTTP/1.1 com keep-alive. Por padrão o teste desliga as novas tentativas da página (gizSemNovaTentativa) e
// mede o TIME_WAIT na porta do servidor: a conexão tem de dar certo sozinha, sem a rede de segurança.
//   node tests/e2e_pdf_agente_primeira_abertura.mjs [--raiz <pasta de outra versão>] [--rodadas N] [--paginas N]
//     [--arquivo um.pdf] [--com-novas-tentativas]
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codigo, entrarNoNavegador } from './acesso.mjs';
import { pastaTemporaria } from './temporario.mjs';

const args = process.argv.slice(2), arg = (n, p) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : p; };
const AQUI = join(dirname(fileURLToPath(import.meta.url)), '..');
const RAIZ = resolve(arg('--raiz', AQUI)), RODADAS = Number(arg('--rodadas', 2)), PAGINAS = Number(arg('--paginas', 231)),
  SEM_NOVAS = !args.includes('--com-novas-tentativas'), ARQUIVO = arg('--arquivo', '');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(res => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
let ok = 0, falhas = 0;
const conferir = (n, c, d = '') => { c ? ok++ : falhas++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && d ? ': ' + d : ''}`); return c; };

function pdfSintetico(n, marca) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (let k = 0; k < n; k++) {
    const conteudo = `q ${(k * 0.3 % 1).toFixed(2)} 0.4 0.6 rg 60 60 720 470 re f Q BT /F1 48 Tf 100 300 Td (${marca} ${k + 1}) Tj ET`;
    objs.push(`<< /Length ${conteudo.length} >>\nstream\n${conteudo}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objs.length} 0 R >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`;
  let out = '%PDF-1.4\n'; const pos = [];
  objs.forEach((o, i) => { pos.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + pos.map(p => String(p).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const tmp = pastaTemporaria('giz-primeira-'), DADOS = join(tmp, 'dados'), ARQS = join(tmp, 'arquivos');
mkdirSync(DADOS, { recursive: true }); mkdirSync(ARQS);
const procs = [];
try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  procs.push(spawn('python', [process.env.ESPIAO_SCRIPT || join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore', env: { ...process.env, ESPIAO_RAIZ: RAIZ } }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  await (await fetch(BASE + '/api/agentes', { method: 'PUT', headers: { 'X-Lousa': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ ligado: true, nivel: 4 }) })).json();
  const mcp = spawn('python', [join(RAIZ, 'mcp', 'giz_livre_mcp.py'), '--dados', DADOS, '--porta', String(PORTA)], { stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(mcp);
  let buf = '', nMsg = 0; const pend = new Map();
  mcp.stdout.setEncoding('utf8');
  mcp.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { const m = JSON.parse(l); pend.get(m.id)?.(m); pend.delete(m.id); } } });
  const rpc = (method, params) => { const id = ++nMsg; mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => { pend.set(id, res); setTimeout(() => pend.delete(id) && rej(new Error('MCP sem resposta')), 120000); }); };
  const ferramenta = async (name, a) => { const r = (await rpc('tools/call', { name, arguments: a })).result; return r.isError ? { erro: r.content[0].text } : r.structuredContent; };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } });

  const porta = await portaLivre();
  procs.push(spawn(EDGE, ['--headless=new', `--remote-debugging-port=${porta}`, `--user-data-dir=${join(tmp, 'perfil')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1600,900', 'about:blank'], { stdio: 'ignore' }));
  let alvo; for (let t = 0; t < 100 && !alvo; t++) { try { alvo = (await (await fetch(`http://127.0.0.1:${porta}/json/list`)).json()).find(x => x.type === 'page'); } catch { await espera(150); } }
  const ws = new WebSocket(alvo.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let n = 0; const pc = new Map(), erros = [], pedidos = new Map(), falhasRede = [], ultimosPedidos = [];
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pc.has(m.id)) { pc.get(m.id)(m); pc.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') erros.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Network.requestWillBeSent') pedidos.set(m.params.requestId, { url: m.params.request.url, metodo: m.params.request.method, t: Date.now() });
    if (m.method === 'Network.loadingFinished') pedidos.delete(m.params.requestId);
    if (m.method === 'Network.loadingFailed') { const p = pedidos.get(m.params.requestId); pedidos.delete(m.params.requestId);
      const emVoo = [...pedidos.values()].map(x => x.metodo + ' ' + x.url.replace(/^https?:\/\/[^/]+/, '').slice(0, 60) + ' há ' + (Date.now() - x.t) + ' ms');
      const ultimos = [...ultimosPedidos].slice(-8);
      falhasRede.push({ ...p, erro: m.params.errorText, cancelado: m.params.canceled, ms: p ? Date.now() - p.t : null, quando: (Date.now() / 1000).toFixed(3), emVoo, ultimos }); }
    if (m.method === 'Network.requestWillBeSent') { ultimosPedidos.push(m.params.request.method + ' ' + m.params.request.url.replace(/^https?:\/\/[^/]+/, '').slice(0, 50)); if (ultimosPedidos.length > 50) ultimosPedidos.shift(); } };
  const cdp = (method, params = {}) => { const id = ++n; ws.send(JSON.stringify({ id, method, params })); return new Promise(res => pc.set(id, m => res(m.result))); };
  const avaliar = async e => (await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }))?.result?.value;
  const ate = async (e, ms = 20000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await avaliar(e).catch(() => false)) return true; await espera(150); } return false; };
  await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('Network.enable');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); await cdp('Page.bringToFront');
  await entrarNoNavegador(cdp, BASE, token);
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}'); } catch {}${SEM_NOVAS ? ' globalThis.gizSemNovaTentativa = true;' : ''}` });
  await cdp('Page.navigate', { url: `${BASE}/#/` });
  await ate(`!!document.querySelector('#gGrid #gNew')`);
  await espera(1500);
  console.log(`Raiz: ${RAIZ}; ${RODADAS} rodadas, PDF de ${PAGINAS} páginas; novas tentativas da página ${SEM_NOVAS ? 'DESLIGADAS' : 'ligadas'}`);
  // TIME_WAIT do lado do servidor: endereço local 127.0.0.1:<porta do servidor>
  const timeWait = () => { try { return execFileSync('netstat', ['-an', '-p', 'tcp'], { encoding: 'utf8' }).split('\n')
    .filter(l => l.includes('TIME_WAIT') && l.trim().split(/\s+/)[1] === `127.0.0.1:${PORTA}`).length; } catch { return -1; } };
  let maxTw = 0;
  // o laço em que a página espera comandos da IA (aberto até 25 s) ocupa uma conexão só: as outras continuam livres
  await espera(1500);
  const paralelo = await avaliar(`(async () => { const t0 = performance.now();
    const rs = await Promise.all(Array.from({ length: 10 }, () => fetch('/api/info').then(r => r.ok).catch(() => false)));
    return { ok: rs.every(Boolean), ms: Math.round(performance.now() - t0) }; })()`);
  const lacos = [...pedidos.values()].filter(x => x.url.includes('/api/agente-vivo/fila')).length;   // em voo agora (CDP)
  conferir(`com o laço da IA esperando, 10 pedidos em paralelo terminam logo (${paralelo?.ms} ms)`, paralelo?.ok && paralelo.ms < 3000, JSON.stringify(paralelo));
  conferir('e a página tem no máximo um laço da IA aberto', lacos <= 1, String(lacos));

  for (let k = 1; k <= RODADAS; k++) {
    const pdf = join(ARQS, `aula ${k}.pdf`);
    if (ARQUIVO) copyFileSync(ARQUIVO, pdf); else writeFileSync(pdf, pdfSintetico(PAGINAS, 'Rodada ' + k));
    const imp = await ferramenta('importar_arquivo', { caminho: pdf, titulo: 'Importado ' + k });
    const bid = imp?.quadro;
    const antesFalhas = falhasRede.length;
    // a galeria se atualiza sozinha; o professor toca no quadro novo logo depois
    const medidor = setInterval(() => { maxTw = Math.max(maxTw, timeWait()); }, 1000);
    await avaliar(`location.hash = '#/b/${bid}'`);
    await ate(`window.__lousa?.S?.id === ${JSON.stringify(bid)}`, 20000);
    const fim = await ate(`(() => { const t = document.getElementById('toast'); const aviso = !t.hidden && /agente de IA/.test(t.textContent) && /(Não foi possível|Não consegui)/.test(t.textContent);
      return aviso || !window.__lousa.S.items.some(i => i.type === 'pendente'); })()`, 180000);
    clearInterval(medidor);
    const toast = await avaliar(`(() => { const t = document.getElementById('toast'); return t.hidden ? '' : t.textContent; })()`);
    const desenhou = await avaliar(`!window.__lousa.S.items.some(i => i.type === 'pendente') && (${!!ARQUIVO} || window.__lousa.S.board.layout.count === ${PAGINAS})`);
    const daRodada = falhasRede.slice(antesFalhas).filter(f => !f.cancelado);
    for (const f of daRodada) console.log('    às', f.quando, 'em voo:', JSON.stringify(f.emVoo), '| últimos:', JSON.stringify(f.ultimos));
    console.log(`  rodada ${k}: ${desenhou ? 'desenhou' : 'NÃO desenhou'}; aviso: ${toast.slice(0, 140) || '(nenhum)'}; falhas de rede: ${JSON.stringify(daRodada.map(f => [f.metodo, f.url.replace(BASE, ''), f.erro, f.ms]))}`);
    conferir(`rodada ${k}: a primeira abertura desenha o PDF, sem falha de rede`, fim && desenhou && !daRodada.length);
    console.log(`    TIME_WAIT do servidor (máximo na rodada até aqui): ${maxTw}`);
    await avaliar(`location.hash = '#/'`); await ate(`!!document.querySelector('#gGrid #gNew')`); await espera(800);
  }
  conferir(`o TIME_WAIT do lado do servidor fica baixo (máximo ${maxTw}; antes, cerca de 600)`, maxTw >= 0 && maxTw < 50, String(maxTw));
  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) { try { p.kill(); } catch {} }
  try { const d = readFileSync(join(tmp, 'giz-livre.log'), 'utf8').split('\n').filter(l => !/aberto:|encerrado/.test(l) && l.trim()); if (d.length) console.log('  diário do servidor:\n    ' + d.slice(-12).join('\n    ')); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
