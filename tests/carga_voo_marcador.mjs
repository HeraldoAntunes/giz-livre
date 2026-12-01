// T3 (25/11/2026): o voo até o marcador (animarVista) parava no meio num quadro de 195 slides. Este teste abre o
// quadro pelo marcador (o caminho da galeria, ?m=) muitas vezes, com a CPU freada, e confere a página final. Com --log,
// grava cada escrita na vista (tempo, valor e pilha) durante o voo, para achar quem mexe nela.
//   node tests/carga_voo_marcador.mjs [--vezes 20] [--cpu 4] [--log]
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { codigo, entrarNoNavegador } from './acesso.mjs';
import { pastaTemporaria, pastaDeEvidencia } from './temporario.mjs';
import { literalJs } from './literal_js.mjs';

const args = process.argv.slice(2), arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const RAIZ = arg('--raiz') ? resolve(arg('--raiz')) : join(dirname(fileURLToPath(import.meta.url)), '..');
const VEZES = +arg('--vezes', 12), CPU = +arg('--cpu', 4), LOG = args.includes('--log');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(res => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
let ok = 0, falhas = 0;
const conferir = (n, c, d = '') => { c ? ok++ : falhas++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && d ? ': ' + d : ''}`); return c; };

function png(w, h, [r, g, b]) {
  const crc = buf => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    let x = 0xffffffff; for (const v of buf) x = t[(x ^ v) & 0xff] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const bloco = (tipo, dados) => { const l = Buffer.alloc(4); l.writeUInt32BE(dados.length); const td = Buffer.concat([Buffer.from(tipo), dados]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const linha = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3])]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), bloco('IHDR', ihdr), bloco('IDAT', deflateSync(Buffer.concat(Array(h).fill(linha)))), bloco('IEND', Buffer.alloc(0))]);
}

// na página: anota cada troca do objeto S, cada S.view = … e cada S.view.x/y/zoom = …, com o tempo e a pilha
const ESPIAO = `(() => {
  if (window.__espiao) return; const log = window.__espiao = []; let visto = null;
  const pilha = () => (new Error().stack || '').split('\\n').slice(2, 7).map(l => l.trim().replace(/^at /, '').replace(/https?:\\/\\/[^/]+\\//, '')).join(' < ');
  const embrulha = v => v && typeof v === 'object' ? new Proxy(v, { set(o, k, x) { o[k] = x; log.push({ t: performance.now(), o: 'campo', k, x, p: pilha() }); return true; } }) : v;
  const vigia = () => { const S = window.__lousa?.S;
    if (S && S !== visto) { visto = S; log.push({ t: performance.now(), o: 'quadro novo', id: S.id });
      let v = embrulha(S.view);
      Object.defineProperty(S, 'view', { configurable: true, enumerable: true, get: () => v,
        set: x => { v = embrulha(x); log.push({ t: performance.now(), o: 'vista', x: x && { x: Math.round(x.x), y: Math.round(x.y), z: +(x.zoom || 0).toFixed(4) }, p: pilha() }); } }); }
    requestAnimationFrame(vigia); };
  vigia(); setInterval(vigia, 4);
})()`;

const tmp = pastaTemporaria('giz-voo-'), DADOS = join(tmp, 'dados');
mkdirSync(DADOS, { recursive: true });
const procs = [];
const passo = 720 + 48;

try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  procs.push(spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore' }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  const api = (metodo, rota, corpo, tipo = 'application/json') => fetch(BASE + rota, { method: metodo, headers: { 'X-Lousa': token, 'Content-Type': tipo }, body: tipo === 'application/json' ? JSON.stringify(corpo) : corpo });
  const cores = [];
  for (let k = 0; k < 10; k++) cores.push((await (await api('POST', '/api/assets', png(64, 36, [20 * k, 120, 200 - 15 * k]), 'image/png')).json()).url);
  await api('PUT', '/api/boards/d1', { board: { version: 2, title: 'Aula fictícia de 195 slides', background: { color: '#ffffff', pattern: 'none' },
    layout: { mode: 'pages', kind: 's169', w: 1280, h: 720, gap: 48, count: 195 }, view: { x: 0, y: -119 * passo * 0.7, zoom: 0.7 },
    items: Array.from({ length: 195 }, (_, k) => ({ id: 'pg' + k, type: 'image', locked: true, x: 0, y: k * passo, w: 1280, h: 720, src: cores[k % 10] })) }, revision: 0, criar: true });
  await api('POST', '/api/marcadores', { novos: [
    { quadro: 'd1', marcador: { id: 'k54', nome: 'Exemplo do slide 54', cx: 640, cy: 53 * passo + 360, w: 1480, pagina: 54, criado: 1793880000000, ordem: 1 } },
    { quadro: 'd1', marcador: { id: 'k150', nome: 'Exercício do slide 150', cx: 640, cy: 149 * passo + 200, w: 900, pagina: 150, criado: 1793880000001, ordem: 2 } }] });

  const porta = await portaLivre();
  procs.push(spawn(EDGE, ['--headless=new', `--remote-debugging-port=${porta}`, `--user-data-dir=${join(tmp, 'perfil')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1920,1080', 'about:blank'], { stdio: 'ignore' }));
  let alvo; for (let t = 0; t < 100 && !alvo; t++) { try { alvo = (await (await fetch(`http://127.0.0.1:${porta}/json/list`)).json()).find(x => x.type === 'page'); } catch { await espera(150); } }
  const ws = new WebSocket(alvo.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let n = 0; const pend = new Map(), erros = [];
  ws.onmessage = ev => { const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') erros.push((m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split(/\r?\n/)[0]); };
  // com limite: a aba escondida pode ser congelada pelo Edge, e um pedido sem resposta travava o teste até o fim do prazo
  const cdp = (method, params = {}) => { const id = ++n; ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => { const t = setTimeout(() => { pend.delete(id); rej(new Error(method + ': sem resposta do navegador em 60 s')); }, 60000);
      pend.set(id, m => { clearTimeout(t); m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result); }); }); };
  const avaliar = async e => { const r = await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('página: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result?.value; };
  const ate = async (e, ms = 15000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await avaliar(e).catch(() => false)) return true; await espera(50); } return false; };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await entrarNoNavegador(cdp, BASE, token);
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}'); } catch {}` + (LOG ? ESPIAO : '') });
  if (CPU > 1) await cdp('Emulation.setCPUThrottlingRate', { rate: CPU });
  const pagina = () => avaliar(`document.getElementById('pgLabel').textContent`);
  const EVID = pastaDeEvidencia('carga_voo_marcador');

  console.log(`Abrir pelo marcador ${VEZES} vezes (CPU ${CPU}x mais lenta${LOG ? ', com o espião da vista' : ''})`);
  const paradas = [];
  for (let k = 0; k < VEZES; k++) {
    const [mk, pg] = k % 2 ? ['k54', 54] : ['k150', 150];
    await cdp('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});   // a aba escondida não fica congelada
    await cdp('Page.navigate', { url: `${BASE}/#/marcadores` }); await espera(600);
    await cdp('Page.navigate', { url: `${BASE}/#/b/d1?m=${mk}` });
    await ate(`window.__lousa?.S?.id === 'd1'`, 30000);
    // o voo dura 120 + 450 ms; com a CPU freada, até uns 3 s. Parou no meio = a página fica parada noutro número
    let txt = ''; for (let t = 0; t < 40; t++) { txt = await pagina(); if (txt.startsWith(`Página ${pg} `)) break; await espera(150); }
    const certo = txt.startsWith(`Página ${pg} `);
    if (!certo) paradas.push({ k, mk, txt, pagina: await avaliar(`(() => new Promise(r => { let q = 0; const f = () => { q++; requestAnimationFrame(f); }; requestAnimationFrame(f);
      setTimeout(() => r({ visivel: document.visibilityState, foco: document.hasFocus(), quadrosEm1s: q, vista: window.__lousa.S.view && { y: Math.round(window.__lousa.S.view.y), z: +window.__lousa.S.view.zoom.toFixed(3) } }), 1000); }))()`) });
    conferir(`rodada ${k + 1}: o marcador do slide ${pg} chega ao slide ${pg}`, certo, txt);
    if (LOG && (!certo || k < 2)) {
      const log = await avaliar('window.__espiao || []');
      writeFileSync(join(EVID, `rodada-${k + 1}-${certo ? 'ok' : 'parou'}.json`), JSON.stringify(log, null, 1));
    }
  }
  // interferência forçada durante o voo pela fitinha (450 ms), com a CPU normal
  console.log('Interferência forçada durante o voo');
  if (CPU > 1) await cdp('Emulation.setCPUThrottlingRate', { rate: 1 });
  await cdp('Page.navigate', { url: `${BASE}/#/` }); await espera(800);
  await cdp('Page.navigate', { url: `${BASE}/#/b/d1` });
  await ate(`window.__lousa?.S?.id === 'd1' && !!document.querySelector('#fitas [data-ids]')`, 30000); await espera(1200);
  await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);
  const fita = id => avaliar(`[...document.querySelectorAll('#fitas [data-ids]')].find(f => f.dataset.ids.split(' ').includes(${literalJs(id)})).click()`);
  const chegou = async pg => { for (let t = 0; t < 30; t++) { if ((await pagina()).startsWith(`Página ${pg} `)) return true; await espera(100); } return false; };
  // 1) a página para de receber quadros de animação no meio do voo (como janela escondida ou coberta)
  await avaliar(`(() => { window.__rafDeVerdade = window.requestAnimationFrame; let n = 0;
    window.requestAnimationFrame = f => n++ < 3 ? window.__rafDeVerdade(f) : 0; })()`);
  // (a página escondida pelo Edge sem janela também segura os relógios: até 1 s a mais)
  await fita('k150'); await espera(2500);
  const semQuadros = await pagina();
  await avaliar(`window.requestAnimationFrame = window.__rafDeVerdade`);
  conferir('sem quadros de animação no meio do voo, ele termina no slide 150 mesmo assim', semQuadros.startsWith('Página 150 '), semQuadros);
  // 2) a janela muda de tamanho no meio do voo
  await fita('k54'); await espera(120);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  conferir('a janela mudou de tamanho no meio do voo, e ele chega ao slide 54', await chegou(54), await pagina());
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false }); await espera(400);
  // 3) o professor mexe na vista no meio do voo (arrasta a lousa): o voo para onde ele deixou, e nada o puxa depois.
  // O arrasto é escrito direto na vista, como o da Mão; a roda do mouse não serve aqui, porque ela é aplicada a cada
  // quadro de animação, e este teste deixa a página escondida de propósito (sem quadros)
  // o toque e o arrasto na mesma chamada, dentro da página: o arrasto vem 120 ms depois do início do voo, qualquer que
  // seja a demora do CDP (antes, com o PC ocupado, o voo já tinha acabado quando o arrasto chegava)
  await avaliar(`(() => { [...document.querySelectorAll('#fitas [data-ids]')].find(f => f.dataset.ids.split(' ').includes('k150')).click();
    setTimeout(() => { const v = window.__lousa.S.view; v.y += 3000; }, 120); })()`);
  await espera(2500);
  const mexido = await pagina();
  conferir('o professor mexeu na vista no meio do voo: ele para ali e não pula para o slide 150 depois', !mexido.startsWith('Página 150 '), mexido);
  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
  if (paradas.length) console.log('  paradas:', JSON.stringify(paradas));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
