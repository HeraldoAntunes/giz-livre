// F5 (26/11/2026): cadeado na barra da seleção. Item travado não se move, não muda de tamanho, não sai pela borracha,
// pelo laço nem pelo Delete; dá para escrever por cima; um toque o seleciona e o cadeado de novo destrava; aparece um
// cadeado pequeno no item; fica gravado no quadro; a cópia nasce destravada; Ctrl+Z desfaz o travar.
//   node tests/e2e_cadeado.mjs [--raiz <pasta de outra versão>]
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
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

function png(w, h, [r, g, b]) {
  const crc = buf => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    let x = 0xffffffff; for (const v of buf) x = t[(x ^ v) & 0xff] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const bloco = (tipo, dados) => { const l = Buffer.alloc(4); l.writeUInt32BE(dados.length); const td = Buffer.concat([Buffer.from(tipo), dados]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const linha = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3])]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), bloco('IHDR', ihdr), bloco('IDAT', deflateSync(Buffer.concat(Array(h).fill(linha)))), bloco('IEND', Buffer.alloc(0))]);
}

const tmp = pastaTemporaria('giz-cadeado-'), DADOS = join(tmp, 'dados');
mkdirSync(DADOS, { recursive: true });
const procs = [];

try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  procs.push(spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore' }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  const api = (metodo, rota, corpo, tipo = 'application/json') => fetch(BASE + rota, { method: metodo, headers: { 'X-Lousa': token, 'Content-Type': tipo }, body: tipo === 'application/json' ? JSON.stringify(corpo) : corpo });
  const src = (await (await api('POST', '/api/assets', png(200, 120, [30, 110, 200]), 'image/png')).json()).url;
  // a imagem, um traço e um retângulo, longe uns dos outros; e um texto
  await api('PUT', '/api/boards/c1', { board: { version: 2, title: 'Cadeado', background: { color: '#ffffff', pattern: 'none' }, view: { x: 0, y: 0, zoom: 1 },
    items: [
      { id: 'img', type: 'image', src, x: 300, y: 200, w: 200, h: 120 },
      { id: 'tr', type: 'stroke', tool: 'pen', color: '#c50f1f', width: 4, pts: [300, 450, 0.5, 400, 470, 0.5, 500, 450, 0.5] },
      { id: 'rt', type: 'shape', kind: 'rect', color: '#107c10', width: 3, x1: 700, y1: 200, x2: 850, y2: 300 },
      { id: 'tx', type: 'text', text: 'Solto', x: 700, y: 450, w: 120, size: 32, color: '#000000' }] }, revision: 0, criar: true });
  const disco = () => JSON.parse(readFileSync(join(DADOS, 'c1.json'), 'utf8'));

  const porta = await portaLivre();
  procs.push(spawn(EDGE, ['--headless=new', `--remote-debugging-port=${porta}`, `--user-data-dir=${join(tmp, 'perfil')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1400,900', 'about:blank'], { stdio: 'ignore' }));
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
  const ateNode = async (f, ms = 15000) => { const fim = Date.now() + ms; while (Date.now() < fim) { try { if (f()) return true; } catch {} await espera(150); } return false; };
  const tecla = async (key, code, vk, modifiers = 0) => { await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers }); };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); await cdp('Page.bringToFront');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await entrarNoNavegador(cdp, BASE, token);
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}'); } catch {}` });
  const EVID = pastaDeEvidencia('e2e_cadeado');
  const foto = async nome => writeFileSync(join(EVID, nome + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp('Page.navigate', { url: `${BASE}/#/b/c1` }); await ate(`window.__lousa?.S?.id === 'c1'`); await espera(900);
  await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);
  await avaliar(`(() => { const S = window.__lousa.S; S.view = { x: 0, y: 0, zoom: 1 }; })()`);
  const naTela = (x, y) => avaliar(`(() => { const v = window.__lousa.S.view; return [${x} * v.zoom + v.x, ${y} * v.zoom + v.y]; })()`);
  const mouse = (type, x, y, mods = 0) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, modifiers: mods });
  const tocar = async (wx, wy) => { const [x, y] = await naTela(wx, wy); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); await espera(250); };
  const arrastar = async (pts, passos = 8) => { const t = []; for (const [x, y] of pts) t.push(await naTela(x, y));
    await mouse('mousePressed', ...t[0]);
    for (let k = 1; k < t.length; k++) for (let j = 1; j <= passos; j++) await mouse('mouseMoved', t[k - 1][0] + (t[k][0] - t[k - 1][0]) * j / passos, t[k - 1][1] + (t[k][1] - t[k - 1][1]) * j / passos);
    await mouse('mouseReleased', ...t.at(-1)); await espera(300); };
  const ferramenta = async t => { await avaliar(`document.querySelector('#inkbar [data-tool=${literalJs(t)}]').click()`); await espera(200); };
  const item = id => avaliar(`(() => { const i = window.__lousa.S.items.find(i => i.id === ${literalJs(id)}); return i ? JSON.parse(JSON.stringify(i)) : null; })()`);
  const ids = () => avaliar(`window.__lousa.S.items.map(i => i.id)`);
  const selecionados = () => avaliar(`[...window.__lousa.sel]`);
  const aviso = () => avaliar(`(() => { const t = document.getElementById('toast'); return t.hidden ? '' : t.textContent; })()`);
  const botao = () => avaliar(`(() => { const b = document.querySelector('#selbar [data-sel="travar"]'); return b && { vis: !document.getElementById('selbar').hidden && !b.hidden, on: b.classList.contains('on') }; })()`);

  // D14 (26/11/2026): o botão das imagens (ex-"Parada") só aparece com 2 imagens ou mais, com nome que diz o que é
  console.log('D14: o botão das imagens na barra de zoom');
  const roteiro = () => avaliar(`(() => { const b = document.getElementById('zParadas'); return { vis: !b.hidden && b.offsetWidth > 0, txt: document.getElementById('zParLbl').textContent,
    dica: document.getElementById('zParProx').title }; })()`);
  conferir('com uma imagem só, o botão não aparece', !(await roteiro()).vis, JSON.stringify(await roteiro()));

  console.log('Travar uma imagem pela barra da seleção');
  await ferramenta('select');
  await tocar(400, 260);
  conferir('tocar seleciona a imagem e a barra mostra o cadeado', (await selecionados()).join() === 'img' && (await botao())?.vis, JSON.stringify(await botao()));
  await avaliar(`document.querySelector('#selbar [data-sel="travar"]').click()`); await espera(300);
  conferir('o cadeado trava (gravado no item) e fica aceso', (await item('img'))?.travado === true && (await botao())?.on);
  conferir('o aviso explica o que é travar', /Travado no lugar/.test(await aviso()), await aviso());
  // o cadeado pequeno no canto do item (no overlay)
  const pix = await avaliar(`(() => { const ov = document.getElementById('ov'), d = ov.getContext('2d').getImageData(Math.round(500 - 6), Math.round(200 + 8), 1, 1).data; return [...d]; })()`);
  conferir('aparece o cadeado pequeno no canto do item', pix[3] > 200, JSON.stringify(pix));
  await foto('1-imagem-travada');

  console.log('Travado não se move, não muda de tamanho e não sai pelo Delete');
  const antes = await item('img');
  { const [x, y] = await naTela(400, 260); await mouse('mousePressed', x, y); await espera(100);
    console.log('    ao apertar:', JSON.stringify({ sel: await selecionados(), aviso: await aviso() }));
    for (let j = 1; j <= 8; j++) await mouse('mouseMoved', x + 25 * j, y + 18 * j);
    await mouse('mouseReleased', x + 200, y + 144); await espera(300); }
  let depois = await item('img');
  conferir('arrastar não move', depois.x === antes.x && depois.y === antes.y, JSON.stringify([depois.x, depois.y]));
  conferir('e avisa como destravar', /destravar/.test(await aviso()), await aviso());
  await arrastar([[500 + 8, 320 + 8], [650, 450]]);   // onde ficaria a alça de tamanho
  depois = await item('img');
  conferir('o canto não muda o tamanho (sem alça)', depois.w === antes.w && depois.h === antes.h, JSON.stringify([depois.w, depois.h]));
  await tocar(400, 260); await tecla('Delete', 'Delete', 46); await espera(300);
  conferir('Delete não apaga o travado', (await ids()).includes('img'));
  conferir('e avisa que ficou', /travado ficou/.test(await aviso()), await aviso());
  await tecla('x', 'KeyX', 88, 2); await espera(300);
  conferir('Ctrl+X também não tira o travado', (await ids()).includes('img'));

  console.log('Dá para escrever por cima');
  await ferramenta('pen0');
  await arrastar([[330, 230], [470, 290]]);
  const novos = (await ids()).filter(i => !['img', 'tr', 'rt', 'tx'].includes(i));
  conferir('um traço novo por cima da imagem travada', novos.length === 1, JSON.stringify(novos));

  console.log('Borracha e laço respeitam o travado');
  await ferramenta('select'); await tocar(400, 469);
  await avaliar(`document.querySelector('#selbar [data-sel="travar"]').click()`); await espera(300);
  conferir('o traço vermelho travado', (await item('tr'))?.travado === true);
  await avaliar(`window.__lousa.sel.clear()`);
  await ferramenta('eraser');
  await arrastar([[290, 455], [510, 455], [400, 480], [400, 200]]);
  conferir('a borracha passa por cima e não apaga o traço travado', (await ids()).includes('tr'));
  conferir('mas apaga o traço solto que foi escrito por cima da imagem', !(await ids()).includes(novos[0]));
  await ferramenta('lasso');
  await arrastar([[250, 150], [900, 150], [900, 520], [250, 520], [250, 150]], 4);
  const pegos = await selecionados();
  conferir('o laço em volta de tudo deixa de fora os travados', pegos.includes('rt') && pegos.includes('tx') && !pegos.includes('img') && !pegos.includes('tr'), JSON.stringify(pegos));
  await tecla('Delete', 'Delete', 46); await espera(300);
  conferir('e o Delete depois do laço só apaga os soltos', JSON.stringify((await ids()).sort()) === JSON.stringify(['img', 'tr']), JSON.stringify(await ids()));

  console.log('Gravado, cópia, desfazer e destravar');
  await avaliar(`window.__lousa.S && (window.gizFechando = false)`);
  conferir('fica gravado no quadro', await ateNode(() => disco().items.filter(i => i.travado).map(i => i.id).sort().join() === 'img,tr', 15000),
    JSON.stringify(disco().items.map(i => [i.id, !!i.travado])));
  await ferramenta('select'); await tocar(400, 260);
  await tecla('d', 'KeyD', 68, 2); await espera(300);
  const copia = (await avaliar(`window.__lousa.S.items.filter(i => i.type === 'image').map(i => ({ id: i.id, t: !!i.travado }))`)).find(i => i.id !== 'img');
  conferir('Ctrl+D: a cópia nasce destravada', copia && copia.t === false, JSON.stringify(copia));
  const r2 = await roteiro();
  conferir('D14: com 2 imagens, a barra de zoom mostra "2 imagens" e a dica diz o que faz', r2.vis && r2.txt === '2 imagens' && /próxima imagem do quadro/.test(r2.dica), JSON.stringify(r2));
  await avaliar(`document.getElementById('zParProx').click()`); await espera(700);
  conferir('D14: a seta leva à primeira: "Imagem 1 de 2"', (await roteiro()).txt === 'Imagem 1 de 2', (await roteiro()).txt);
  await tecla('z', 'KeyZ', 90, 2); await espera(300);
  await tocar(400, 260);
  await avaliar(`document.querySelector('#selbar [data-sel="travar"]').click()`); await espera(300);
  conferir('tocar no travado e no cadeado destrava', (await item('img'))?.travado === undefined && !(await botao())?.on);
  await tecla('z', 'KeyZ', 90, 2); await espera(300);
  conferir('Ctrl+Z volta a travar (uma entrada do Desfazer)', (await item('img'))?.travado === true);
  await tecla('y', 'KeyY', 89, 2); await espera(300);
  await tocar(400, 260);
  const a2 = await item('img');
  await arrastar([[400, 260], [450, 300]]);
  const d2 = await item('img');
  conferir('destravado, volta a mover', Math.round(d2.x - a2.x) === 50 && Math.round(d2.y - a2.y) === 40, JSON.stringify([d2.x - a2.x, d2.y - a2.y]));
  await tocar(450, 300); await tecla('Delete', 'Delete', 46); await espera(300);
  conferir('e o Delete apaga', !(await ids()).includes('img'));

  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
