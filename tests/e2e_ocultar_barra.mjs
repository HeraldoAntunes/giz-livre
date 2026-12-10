// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// F9 (pedido do professor, 10/12/2026): esconder a barra da apresentação, se ele quiser. Confere com cliques, caneta,
// toque e teclas de verdade: o botão da barra esconde, a alça embaixo traz de volta (mouse, caneta e dedo), o Tab faz
// as duas coisas, a escolha fica guardada para a próxima apresentação (com um aviso ao começar), desenhar continua com a
// barra escondida e o Tab fora da apresentação continua no modo aula. Edge sem janela; nada abre na tela.
//   node tests/e2e_ocultar_barra.mjs
//   node tests/e2e_ocultar_barra.mjs --exe <pasta com GizLivre.exe>: a janela de verdade (WebView2), com perfil, quadros e
//     porta de teste; ABRE JANELA NA TELA (tela cheia): só com o SIM do professor
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codigo, entrarNoNavegador } from './acesso.mjs';
import { pastaTemporaria } from './temporario.mjs';

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');
const EVID = join(RAIZ, 'build', 'evidencia', 'f9-ocultar-barra');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
const espera = ms => new Promise(r => setTimeout(r, ms));
const portaLivre = () => new Promise(res => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
let ok = 0, falhas = 0;
const conferir = (n, c, d = '') => { c ? ok++ : falhas++; console.log(`  ${c ? '✓' : '✗'} ${n}${!c && d ? ': ' + d : ''}`); return c; };

const tmp = pastaTemporaria('giz-f9-'), DADOS = join(tmp, 'dados');
const iExe = process.argv.indexOf('--exe'), PROG = iExe >= 0 ? process.argv[iExe + 1] : null;
const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
let servidor, nav, ws, n = 0;
const pend = new Map(), erros = [];
const cdp = (method, params = {}) => { const id = ++n; ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => { pend.set(id, m => m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result));
    setTimeout(() => { if (pend.delete(id)) rej(new Error('sem resposta: ' + method)); }, 30000); }); };
const avaliar = async e => { const r = await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('página: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result?.value; };
const ate = async (e, ms = 8000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await avaliar(e).catch(() => false)) return true; await espera(100); } return false; };
const tecla = async (key, code, vk) => { await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }); };
const centro = sel => avaliar(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width }; })()`);
// clique de mouse ou toque da caneta (o CDP manda pointerType "pen") no meio do elemento
const tocar = async (sel, pointerType = 'mouse') => {
  const c = await centro(sel);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
    await cdp('Input.dispatchMouseEvent', { type, x: c.x, y: c.y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, pointerType });
};
const dedo = async sel => {
  const c = await centro(sel);
  await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: c.x, y: c.y }] });
  await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};
const visivel = sel => avaliar(`(() => { const e = document.querySelector('${sel}'); return !!e && e.offsetWidth > 0 && getComputedStyle(e).display !== 'none'; })()`);
const estado = async () => ({ barra: await visivel('#presentbar'), alca: await visivel('#ppMostrar'),
  guardado: await avaliar(`JSON.parse(localStorage.getItem('lousa.cfg') || '{}').barraApresOculta === true`) });
const foto = async nome => { if (PROG) nome = 'janela-' + nome; const r = await cdp('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(EVID, nome), Buffer.from(r.data, 'base64')); };

try {
  mkdirSync(DADOS, { recursive: true }); mkdirSync(EVID, { recursive: true });
  const pc = await portaLivre();
  if (PROG) {
    process.env.GIZ_SEM_CAIXAS = join(tmp, 'caixas.txt');   // nenhuma caixa de mensagem na tela
    nav = spawn(join(PROG, 'GizLivre.exe'), ['--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore', detached: true,
      env: { ...process.env, GIZ_JANELA_DADOS: join(tmp, 'perfil-janela'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${pc}` } });
  } else servidor = spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore' });
  let token = ''; for (let t = 0; t < 300 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  if (!PROG) nav = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${pc}`, `--user-data-dir=${join(tmp, 'perfil')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1600,900', 'about:blank'], { stdio: 'ignore' });
  let alvo; for (let t = 0; t < 300 && !alvo; t++) { try { alvo = (await (await fetch(`http://127.0.0.1:${pc}/json/list`)).json()).find(x => x.type === 'page' && (!PROG || x.url.startsWith(BASE))); } catch {} if (!alvo) await espera(150); }
  if (!alvo) throw new Error('a página não apareceu no protocolo de depuração');
  ws = new WebSocket(alvo.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  ws.onmessage = ev => { const m = JSON.parse(ev.data);
    if (m.id) { const f = pend.get(m.id); if (typeof f === 'function') f(m); pend.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') erros.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await entrarNoNavegador(cdp, BASE, token);
  if (!PROG) await cdp('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const L = { mode: 'pages', kind: 's169', w: 1280, h: 720, gap: 48, count: 3 };
  const g = await fetch(`${BASE}/api/boards/f9`, { method: 'PUT', headers: { 'X-Lousa': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ board: { version: 2, title: 'F9', background: { color: '#ffffff', pattern: 'none' }, layout: L, view: null, items: [] }, revision: 0, criar: true }) });
  conferir('quadro de teste criado', g.ok);
  await cdp('Page.navigate', { url: `${BASE}/#/b/f9` });
  conferir('editor abriu', await ate('window.__lousa?.S?.id === "f9"', 30000));
  await espera(800);
  await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);

  // começa a apresentação (F5, como o passador de slides)
  await tecla('F5', 'F5', 116);
  conferir('a apresentação começou', await ate(`document.getElementById('board').classList.contains('present')`));
  await espera(400);
  let e = await estado();
  conferir('a barra aparece, sem a alça', e.barra && !e.alca, JSON.stringify(e));
  conferir('a barra tem o botão de ocultar', await visivel('#ppOcultar'));

  // o botão da barra esconde (mouse)
  await tocar('#ppOcultar');
  await espera(300);
  e = await estado();
  conferir('o botão esconde a barra e mostra a alça', !e.barra && e.alca, JSON.stringify(e));
  conferir('a escolha fica guardada', e.guardado);
  const alca = await centro('#ppMostrar');
  const tela = await avaliar('({ w: innerWidth, h: innerHeight })');
  conferir('a alça fica embaixo, no meio, e é pequena', Math.abs(alca.x - tela.w / 2) < 2 && alca.y > tela.h - 40 && alca.w <= 80, JSON.stringify({ alca, tela }));
  await foto('barra-escondida.png');

  // desenhar continua com a barra escondida (a caneta é a ferramenta da apresentação)
  const n0 = await avaliar('window.__lousa.S.items.length');
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 600, y: 400, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen' });
  for (let i = 1; i <= 8; i++) await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600 + i * 20, y: 400 + i * 5, button: 'left', buttons: 1, pointerType: 'pen' });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 760, y: 440, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen' });
  conferir('a caneta desenha com a barra escondida', await ate(`window.__lousa.S.items.length === ${n0 + 1}`, 4000));

  // a alça traz de volta: com a caneta, com o dedo e com o mouse
  await tocar('#ppMostrar', 'pen');
  await espera(300);
  e = await estado();
  conferir('a caneta na alça traz a barra de volta', e.barra && !e.alca && !e.guardado, JSON.stringify(e));
  await tocar('#ppOcultar'); await espera(200);
  await dedo('#ppMostrar'); await espera(300);
  e = await estado();
  conferir('o dedo na alça traz a barra de volta', e.barra && !e.alca, JSON.stringify(e));
  await foto('barra-de-volta.png');

  // Tab esconde e mostra
  await tecla('Tab', 'Tab', 9); await espera(200);
  e = await estado();
  conferir('Tab esconde a barra', !e.barra && e.alca && e.guardado, JSON.stringify(e));
  await tecla('Tab', 'Tab', 9); await espera(200);
  e = await estado();
  conferir('Tab de novo mostra a barra', e.barra && !e.alca && !e.guardado, JSON.stringify(e));

  // escondida, a escolha vale na próxima apresentação, com um aviso de como trazer
  await tecla('Tab', 'Tab', 9); await espera(200);
  await tecla('Escape', 'Escape', 27);
  conferir('Esc sai da apresentação', await ate(`!document.getElementById('board').classList.contains('present')`));
  conferir('fora da apresentação, nem barra nem alça', !(await visivel('#presentbar')) && !(await visivel('#ppMostrar')));
  await tecla('Tab', 'Tab', 9); await espera(200);
  conferir('fora da apresentação, Tab continua no modo aula', await avaliar(`document.getElementById('board').classList.contains('clean')`));
  await tecla('Tab', 'Tab', 9); await espera(200);
  await tecla('F5', 'F5', 116);
  await ate(`document.getElementById('board').classList.contains('present')`);
  await espera(400);
  e = await estado();
  conferir('na próxima apresentação a barra começa escondida', !e.barra && e.alca, JSON.stringify(e));
  const aviso = await avaliar(`document.getElementById('toast')?.textContent || ''`);
  conferir('um aviso diz como trazer a barra', /alça embaixo|Tab/.test(aviso), aviso);
  conferir('o modo aula não ficou ligado junto', !(await avaliar(`document.getElementById('board').classList.contains('clean')`)));
  await tocar('#ppMostrar'); await espera(200);
  conferir('o mouse na alça traz a barra de volta', (await estado()).barra);
  conferir('nenhum erro na página', erros.length === 0, erros.slice(0, 3).join(' | '));
} catch (x) { falhas++; console.log('  ✗ parou: ' + x.message); }
finally {
  try { await fetch(BASE + '/api/sair', { method: 'POST' }); } catch {}
  // a janela: só a árvore do GizLivre.exe deste teste (WebView2 e servidor), pelo PID dele
  if (PROG && nav?.pid) { await espera(1500); spawnSync('taskkill', ['/PID', String(nav.pid), '/T', '/F'], { stdio: 'ignore' }); }
  else { try { nav?.kill(); } catch {} try { servidor?.kill(); } catch {} }
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
