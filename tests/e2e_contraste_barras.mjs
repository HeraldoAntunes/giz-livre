// D12 (26/11/2026): o ícone da Mão às vezes ficava branco sobre branco. Este teste mede o contraste de verdade de cada
// ícone das barras (cor do traço contra o fundo atrás dele, com as camadas semitransparentes compostas sobre a cor do
// quadro) em todas as combinações: quadro claro, verde e preto; barras com nomes, só ícones e Compacto; ferramenta
// ativa ou não; ponteiro em cima ou não; fora e dentro da apresentação. Mínimo de 3:1 (WCAG, elementos gráficos).
//   node tests/e2e_contraste_barras.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codigo, entrarNoNavegador } from './acesso.mjs';
import { pastaTemporaria, pastaDeEvidencia } from './temporario.mjs';
import { literalJs } from './literal_js.mjs';

const args = process.argv.slice(2), iR = args.indexOf('--raiz');
const RAIZ = iR >= 0 ? resolve(args[iR + 1]) : join(dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(res => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
let ok = 0, falhas = 0;
const conferir = (n, c, d = '') => { c ? ok++ : falhas++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && d ? ': ' + d : ''}`); return c; };
const MINIMO = 3;

// na página: o contraste de cada ícone visível das barras
const MEDIR = `(() => {
  const rgba = s => { const m = (s.match(/[\\d.]+/g) || [0, 0, 0, 0]).map(Number); return [m[0], m[1], m[2], m.length > 3 ? m[3] : 1]; };
  const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const contraste = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const sobre = (cima, baixo) => [0, 1, 2].map(i => cima[i] * cima[3] + baixo[i] * (1 - cima[3]));
  const quadro = rgba(getComputedStyle(document.body).backgroundColor);
  const corQuadro = (window.__lousa?.S?.board?.background?.color || '#ffffff').replace('#', '');
  const base = [0, 2, 4].map(i => parseInt(corQuadro.slice(i, i + 2), 16));
  const fundo = el => { const c = []; for (let e = el; e && e !== document.body; e = e.parentElement) { const k = rgba(getComputedStyle(e).backgroundColor); if (k[3] > 0) c.push(k); if (k[3] >= 1) break; }
    return c.reverse().reduce((acc, k) => sobre(k, acc), base); };
  const res = [];
  for (const b of document.querySelectorAll('#board .bar:not([hidden]) .ib')) {
    const r = b.getBoundingClientRect(), svg = b.querySelector('svg');
    if (!svg || r.width < 2 || getComputedStyle(b).visibility === 'hidden' || b.closest('[hidden]')) continue;
    const cor = rgba(getComputedStyle(svg).color), bg = fundo(b), alfaTraco = cor[3];
    const traco = sobre(cor, bg);
    res.push({ id: b.id || b.dataset.tool || b.dataset.icon || b.querySelector('[data-icon]')?.dataset.icon || b.title.slice(0, 20),
      barra: b.closest('.bar').id || b.closest('.bar').className, c: +contraste(traco, bg).toFixed(2),
      cor: traco.map(Math.round).join(','), fundo: bg.map(Math.round).join(','), alfaTraco });
  }
  return res;
})()`;

const tmp = pastaTemporaria('giz-contraste-'), DADOS = join(tmp, 'dados');
mkdirSync(DADOS, { recursive: true });
const procs = [];

try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  procs.push(spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore' }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  const api = (metodo, rota, corpo) => fetch(BASE + rota, { method: metodo, headers: { 'X-Lousa': token, 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined });
  const FUNDOS = [['claro', '#ffffff'], ['verde', '#1f3a2c'], ['preto', '#111111']];
  for (const [id, cor] of FUNDOS) await api('PUT', `/api/boards/q${id}`, { board: { version: 2, title: 'Quadro ' + id, background: { color: cor, pattern: 'none' },
    layout: { mode: 'pages', kind: 's169', w: 1280, h: 720, gap: 48, count: 3 }, items: [] }, revision: 0, criar: true });

  const porta = await portaLivre();
  procs.push(spawn(EDGE, ['--headless=new', `--remote-debugging-port=${porta}`, `--user-data-dir=${join(tmp, 'perfil')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1920,1080', 'about:blank'], { stdio: 'ignore' }));
  let alvo; for (let t = 0; t < 100 && !alvo; t++) { try { alvo = (await (await fetch(`http://127.0.0.1:${porta}/json/list`)).json()).find(x => x.type === 'page'); } catch { await espera(150); } }
  const ws = new WebSocket(alvo.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let n = 0; const pend = new Map(), erros = [];
  ws.onmessage = ev => { const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') erros.push((m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split(/\r?\n/)[0]); };
  const cdp = (method, params = {}) => { const id = ++n; ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => pend.set(id, m => m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result))); };
  const avaliar = async e => { const r = await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('página: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result?.value; };
  const ate = async (e, ms = 15000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await avaliar(e).catch(() => false)) return true; await espera(100); } return false; };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); await cdp('Page.bringToFront');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await entrarNoNavegador(cdp, BASE, token);
  const EVID = pastaDeEvidencia('e2e_contraste_barras');
  const foto = async nome => writeFileSync(join(EVID, nome + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  const ruins = [];
  for (const modo of ['nomes', 'icones', 'compacto']) {
    await cdp('Page.navigate', { url: 'about:blank' }); await espera(150);
    await cdp('Page.navigate', { url: `${BASE}/#/` }); await espera(400);
    await avaliar(`(() => { try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}');
      const c = JSON.parse(localStorage.getItem('lousa.cfg') || '{}'); c.barNomes = ${literalJs(modo)}; c.teachBar = true; localStorage.setItem('lousa.cfg', JSON.stringify(c)); } catch {} })()`);
    for (const [fundo] of FUNDOS) {
      await cdp('Page.navigate', { url: 'about:blank' }); await espera(150);
      await cdp('Page.navigate', { url: `${BASE}/#/b/q${fundo}` });
      await ate(`window.__lousa?.S?.id === 'q${fundo}'`); await espera(700);
      await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);
      for (const ferramenta of ['pen0', 'hand']) {
        await avaliar(`document.querySelector('#inkbar [data-tool=${literalJs(ferramenta)}]')?.click()`); await espera(250);
        for (const pairando of [false, true]) {
          const [hx, hy] = await avaliar(`(() => { const r = document.querySelector('#inkbar [data-tool="hand"]').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
          await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pairando ? hx : 960, y: pairando ? hy : 600 }); await espera(150);
          const caso = `${modo}, quadro ${fundo}, ${ferramenta === 'hand' ? 'Mão ativa' : 'Mão inativa'}${pairando ? ', ponteiro na Mão' : ''}`;
          const medidas = await avaliar(MEDIR);
          const mao = medidas.find(m => m.id === 'hand');
          conferir(`${caso}: ícone da Mão com contraste ≥ ${MINIMO}`, mao && mao.c >= MINIMO, JSON.stringify(mao));
          for (const m of medidas) if (m.c < MINIMO) ruins.push({ caso, ...m });
          if (ferramenta === 'hand' && !pairando) await foto(`${modo}-${fundo}-mao-ativa`);
          // o cursor da Mão sobre o quadro (D12, pedido da gestão): o próprio, com o do sistema de reserva, e visível
          if (ferramenta === 'hand' && !pairando && modo === 'nomes') {
            const cur = await avaliar(`(async () => {
              const ov = document.getElementById('ov'), res = {};
              for (const classe of ['c-pan', 'c-panning']) {
                const antes = ov.className; ov.className = classe; const css = getComputedStyle(ov).cursor; ov.className = antes;
                const m = css.match(/url\\("(data:image\\/svg\\+xml[^"]+)"\\)/);
                if (!m) { res[classe] = { css: css.slice(0, 60) }; continue; }
                const img = new Image(); img.src = m[1]; await img.decode();
                const hex = (window.__lousa.S.board.background.color || '#ffffff').replace('#', ''), bg = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
                const c = document.createElement('canvas'); c.width = c.height = 32; const x = c.getContext('2d');
                x.fillStyle = '#' + hex; x.fillRect(0, 0, 32, 32); x.drawImage(img, 0, 0, 32, 32);
                const d = x.getImageData(0, 0, 32, 32).data;
                const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
                const ct = (a, b) => { const [p, q] = [lum(a), lum(b)].sort((u, v) => v - u); return (p + 0.05) / (q + 0.05); };
                let fortes = 0, maior = 1;
                for (let i = 0; i < d.length; i += 4) { const k = ct([d[i], d[i + 1], d[i + 2]], bg); maior = Math.max(maior, k); if (k >= 4.5) fortes++; }
                res[classe] = { proprio: true, reserva: /,\\s*grab(bing)?$/.test(css), fortes, maior: +maior.toFixed(1) };
              }
              return res; })()`);
            for (const [classe, nome] of [['c-pan', 'mão aberta'], ['c-panning', 'mão fechada (arrastando)']]) {
              const r = cur[classe];
              conferir(`cursor da Mão, ${nome}, no quadro ${fundo}: próprio, com o do sistema de reserva, e traço com contraste ≥ 4,5`,
                r?.proprio && r.reserva && r.fortes >= 40, JSON.stringify(r));
            }
          }
        }
      }
      // na apresentação: as barras que aparecem nela
      await avaliar(`document.getElementById('bPresent').click()`); await espera(900);
      const medidas = await avaliar(MEDIR);
      for (const m of medidas) if (m.c < MINIMO) ruins.push({ caso: `${modo}, quadro ${fundo}, apresentação`, ...m });
      await foto(`${modo}-${fundo}-apresentacao`);
      await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await espera(400);
    }
  }
  // foto dos dois cursores da Mão, 3 vezes maiores, sobre os três fundos (evidência para o professor)
  const prova = await avaliar(`(async () => {
    const ov = document.getElementById('ov'), urls = [];
    for (const k of ['c-pan', 'c-panning']) { const a = ov.className; ov.className = k; urls.push(getComputedStyle(ov).cursor.match(/url\\("([^"]+)"\\)/)?.[1]); ov.className = a; }
    const imgs = await Promise.all(urls.map(async u => { const i = new Image(); i.src = u; await i.decode(); return i; }));
    const fundos = ${literalJs(FUNDOS.map(([, c]) => c))}, c = document.createElement('canvas'); c.width = 3 * 220; c.height = 140;
    const x = c.getContext('2d'); x.imageSmoothingEnabled = false;
    fundos.forEach((f, k) => { x.fillStyle = f; x.fillRect(k * 220, 0, 220, 140); imgs.forEach((im, j) => x.drawImage(im, k * 220 + 14 + j * 104, 22, 96, 96)); });
    return c.toDataURL('image/png').split(',')[1]; })()`);
  writeFileSync(join(EVID, 'cursor-mao.png'), Buffer.from(prova, 'base64'));
  writeFileSync(join(EVID, 'icones-com-pouco-contraste.json'), JSON.stringify(ruins, null, 1));
  const porIcone = [...new Set(ruins.map(r => `${r.id} (${r.barra}) em ${r.caso.replace(/, (Mão ativa|Mão inativa)(, ponteiro na Mão)?/, '')}`))];
  conferir(`nenhum ícone das barras abaixo de ${MINIMO}:1 em nenhuma combinação`, !ruins.length, `${ruins.length} medidas; ${porIcone.slice(0, 12).join(' | ')}`);
  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
