// F3 (26/11/2026): na galeria, arrastar quadros para uma pasta (mouse, caneta e dedo), selecionar vários, Desfazer,
// tirar da pasta por "Todos os quadros", a confirmação de tirar de outra pasta na pesquisa (D5) e o menu "Mover para a
// pasta" que continua. Sem janela (Edge sem janela, dados de teste).
//   node tests/e2e_galeria_arrastar.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

const tmp = pastaTemporaria('giz-arrastar-'), DADOS = join(tmp, 'dados');
mkdirSync(DADOS, { recursive: true });
const procs = [];

try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  procs.push(spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore' }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  const api = (metodo, rota, corpo) => fetch(BASE + rota, { method: metodo, headers: { 'X-Lousa': token, 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined });
  const criar = (id, titulo, pasta) => api('PUT', `/api/boards/${id}`, { board: { version: 2, title: titulo, background: { color: '#ffffff', pattern: 'none' },
    items: [], ...(pasta ? { folder: pasta } : {}) }, revision: 0, criar: true });
  for (const [id, t, p] of [['qa', 'Aula A fictícia'], ['qb', 'Aula B fictícia'], ['qc', 'Aula C fictícia'], ['qd', 'Aula D fictícia'],
    ['qe', 'Aula E fictícia'], ['qq', 'Química fictícia', 'Química'], ['qf', 'Física fictícia', 'Física']]) await criar(id, t, p);
  const pasta = id => JSON.parse(readFileSync(join(DADOS, id + '.json'), 'utf8')).folder || '';

  const porta = await portaLivre();
  procs.push(spawn(EDGE, ['--headless=new', `--remote-debugging-port=${porta}`, `--user-data-dir=${join(tmp, 'perfil')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' }));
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
  const ate = async (e, ms = 10000) => { const fim = Date.now() + ms; while (Date.now() < fim) { if (await avaliar(e).catch(() => false)) return true; await espera(100); } return false; };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); await cdp('Page.bringToFront');   // o Edge sem janela às vezes esconde a aba
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
  await entrarNoNavegador(cdp, BASE, token);
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}');
    localStorage.setItem('lousa.galeria', '{"vitrine":false,"tam":"M"}'); } catch {}` });
  const EVID = pastaDeEvidencia('e2e_galeria_arrastar');
  const foto = async nome => writeFileSync(join(EVID, nome + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  // cada parte começa com a página carregada do zero: voltar de um quadro deixava a galeria velha no DOM até a nova ser
  // desenhada, e ir para o mesmo "#/" não recarregava (a pesquisa da parte anterior continuava)
  const galeria = async (hash = '#/') => {
    await cdp('Page.navigate', { url: 'about:blank' }); await espera(200);
    await cdp('Page.navigate', { url: `${BASE}/${hash}` });
    // na raiz, espera também as pastas (os cartões chegavam antes delas na 1ª abertura)
    await ate(`!!document.querySelector('#gGrid .card[data-id]') && (${literalJs(hash)} !== '#/' || document.querySelectorAll('#gGrid .fcard').length >= 2)`, 15000); await espera(300);
    await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);
  };
  const centro = sel => avaliar(`(() => { const r = document.querySelector(${literalJs(sel)}).getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
  const mouse = (type, x, y, mods = 0) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, modifiers: mods });
  const arrastarMouse = async (de, para) => {
    const [x0, y0] = await centro(de), [x1, y1] = await centro(para);
    await mouse('mousePressed', x0, y0);
    for (let k = 1; k <= 10; k++) await mouse('mouseMoved', x0 + (x1 - x0) * k / 10, y0 + (y1 - y0) * k / 10);
    const destacado = await avaliar(`!!document.querySelector(${literalJs(para)})?.classList.contains('alvo')`);
    await mouse('mouseReleased', x1, y1);
    return destacado;
  };
  // caneta e dedo: PointerEvents de verdade do navegador (o Input.dispatchTouchEvent trava no Edge sem janela)
  const ponteiro = async (tipo, de, para, segurar = 0, passos = 10) => {
    const [x0, y0] = await centro(de), [x1, y1] = para ? await centro(para) : [x0, y0];
    return avaliar(`(async () => { const el = document.elementFromPoint(${x0}, ${y0}), z = ms => new Promise(r => setTimeout(r, ms));
      const ev = (t, x, y, alvo) => alvo.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 7, pointerType: ${literalJs(tipo)},
        isPrimary: true, clientX: x, clientY: y, button: t === 'pointermove' ? -1 : 0, buttons: t === 'pointerup' ? 0 : 1 }));
      ev('pointerdown', ${x0}, ${y0}, el); await z(${segurar});
      for (let k = 1; k <= ${passos}; k++) { ev('pointermove', ${x0} + ${x1 - x0} * k / ${passos}, ${y0} + ${y1 - y0} * k / ${passos}, window); await z(25); }
      ev('pointerup', ${x1}, ${y1}, window); await z(400); return location.hash; })()`);
  };
  const aviso = () => avaliar(`(() => { const t = document.getElementById('toast'); return t.hidden ? '' : t.textContent; })()`);
  const desfazer = () => avaliar(`document.querySelector('#toast .toast-btn').click()`);
  const card = id => `#gGrid .card[data-id="${id}"]`, fcard = nome => `#gGrid .fcard[data-folder="${nome}"]`;

  console.log('Mouse: arrastar um quadro para a pasta');
  await galeria();
  conferir('a galeria mostra as pastas e os quadros sem pasta', await avaliar(`document.querySelectorAll('#gGrid .fcard').length === 2 && document.querySelectorAll('#gGrid .card[data-id]').length === 5`),
    await avaliar(`JSON.stringify({ pastas: [...document.querySelectorAll('#gGrid .fcard')].map(f => f.dataset.folder), quadros: [...document.querySelectorAll('#gGrid .card[data-id]')].map(c => c.dataset.id) })`));
  const destacou = await arrastarMouse(card('qa'), fcard('Física'));
  conferir('a pasta se destaca enquanto o cartão passa por cima', destacou);
  await ate(`!document.querySelector(${literalJs(card('qa'))})`);
  conferir('soltar na pasta põe o quadro nela (gravado)', pasta('qa') === 'Física', pasta('qa'));
  conferir('o aviso diz para onde foi e tem "Desfazer"', /movido para a pasta "Física"/.test(await aviso()) && await avaliar(`!!document.querySelector('#toast .toast-btn')`), await aviso());
  conferir('depois do arrasto, o quadro não abriu', (await avaliar('location.hash')) === '#/');
  await foto('1-depois-de-mover');
  await desfazer(); await ate(`!!document.querySelector(${literalJs(card('qa'))})`);
  conferir('"Desfazer" devolve o quadro para onde estava', pasta('qa') === '');

  console.log('Mouse: um clique continua abrindo (só vira arrasto depois de alguns pixels)');
  { const [x, y] = await centro(card('qb'));
    await mouse('mousePressed', x, y); await mouse('mouseMoved', x + 3, y + 2); await mouse('mouseReleased', x + 3, y + 2); }
  conferir('clique com 3 px de tremida abre o quadro, não arrasta', await ate(`location.hash === '#/b/qb'`) && pasta('qb') === '');
  await galeria();

  console.log('Vários selecionados (Ctrl + clique), arrastar um leva todos');
  for (const id of ['qc', 'qd']) { const [x, y] = await centro(card(id)); await mouse('mousePressed', x, y, 2); await mouse('mouseReleased', x, y, 2); }
  conferir('Ctrl + clique seleciona sem abrir', (await avaliar('location.hash')) === '#/' && await avaliar(`document.querySelectorAll('#gGrid .card.sel').length`) === 2,
    await avaliar(`JSON.stringify({ hash: location.hash, sel: [...document.querySelectorAll('#gGrid .card.sel')].map(c => c.dataset.id) })`));
  conferir('a barra mostra "2 quadros selecionados"', (await avaliar(`document.getElementById('gSelBar')?.textContent || ''`)).includes('2 quadros selecionados'));
  await foto('2-dois-selecionados');
  await arrastarMouse(card('qd'), fcard('Química'));
  await ate(`!document.querySelector(${literalJs(card('qc'))}) && !document.querySelector(${literalJs(card('qd'))})`);
  conferir('os dois foram para "Química"', pasta('qc') === 'Química' && pasta('qd') === 'Química', `${pasta('qc')} ${pasta('qd')}`);
  conferir('o aviso fala dos 2', /2 quadros movidos/.test(await aviso()), await aviso());
  conferir('a seleção acaba depois de mover', !(await avaliar(`!!document.getElementById('gSelBar')`)));
  await desfazer(); await ate(`!!document.querySelector(${literalJs(card('qc'))}) && !!document.querySelector(${literalJs(card('qd'))})`);
  conferir('"Desfazer" devolve os dois', pasta('qc') === '' && pasta('qd') === '');
  // Esc limpa a seleção
  { const [x, y] = await centro(card('qe')); await mouse('mousePressed', x, y, 8); await mouse('mouseReleased', x, y, 8); }
  conferir('Shift + clique também seleciona', await avaliar(`document.querySelectorAll('#gGrid .card.sel').length`) === 1);
  await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  conferir('Esc limpa a seleção', await ate(`!document.querySelector('#gGrid .card.sel') && !document.getElementById('gSelBar')`, 3000));

  console.log('Caneta e dedo');
  const h1 = await ponteiro('pen', card('qb'), fcard('Física'));
  await ate(`!document.querySelector(${literalJs(card('qb'))})`);
  conferir('a caneta arrasta depois de alguns pixels', pasta('qb') === 'Física' && h1 === '#/', `${pasta('qb')} ${h1}`);
  await desfazer(); await ate(`!!document.querySelector(${literalJs(card('qb'))})`);
  const h2 = await ponteiro('touch', card('qb'), fcard('Física'), 0);
  conferir('o dedo que anda logo não arrasta (é rolagem)', pasta('qb') === '' && h2 === '#/', `${pasta('qb')} ${h2}`);
  const h3 = await ponteiro('touch', card('qb'), fcard('Física'), 600);
  await ate(`!document.querySelector(${literalJs(card('qb'))})`);
  conferir('o dedo que segura parado e depois anda arrasta', pasta('qb') === 'Física' && h3 === '#/', `${pasta('qb')} ${h3}`);
  await desfazer(); await ate(`!!document.querySelector(${literalJs(card('qb'))})`);
  await ponteiro('pen', card('qe'), null, 600, 1);
  conferir('a caneta que segura parada e solta seleciona, sem abrir', (await avaliar('location.hash')) === '#/' && await avaliar(`!!document.querySelector(${literalJs(card('qe'))})?.classList.contains('sel')`));
  await ponteiro('touch', card('qe'), null, 600, 1);
  conferir('o dedo que segura de novo tira da seleção', !(await avaliar(`document.querySelector(${literalJs(card('qe'))}).classList.contains('sel')`)));

  console.log('Dentro da pasta: soltar em "Todos os quadros" tira da pasta');
  await galeria('#/p/' + encodeURIComponent('Química'));
  const dest = await arrastarMouse(card('qq'), '#gGrid .g-back');
  await ate(`!document.querySelector(${literalJs(card('qq'))})`);
  conferir('"Todos os quadros" se destaca e, solto ali, o quadro sai da pasta', dest && pasta('qq') === '', `${dest} ${pasta('qq')}`);
  await desfazer(); await ate(`!!document.querySelector(${literalJs(card('qq'))})`);
  conferir('e "Desfazer" o põe de volta em "Química"', pasta('qq') === 'Química');

  console.log('Pesquisa: tirar de outra pasta pede confirmação (D5)');
  await galeria();
  await avaliar(`(() => { const s = document.getElementById('gSearch'); s.value = 'física'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ate(`!!document.querySelector(${literalJs(card('qf'))}) && !!document.querySelector(${literalJs(fcard('Física'))})`);
  // a pasta "Química" não aparece na pesquisa "física": a única pasta à vista é a própria Física; procura por "fictícia"
  await avaliar(`(() => { const s = document.getElementById('gSearch'); s.value = 'ica'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ate(`!!document.querySelector(${literalJs(card('qf'))}) && !!document.querySelector(${literalJs(fcard('Química'))})`);
  await arrastarMouse(card('qf'), fcard('Química'));
  const pergunta = await ate(`[...document.querySelectorAll('dialog[open]')].some(d => d.textContent.includes('Tirar de outra pasta?'))`, 5000);
  conferir('arrastar da "Física" para a "Química" na pesquisa pergunta antes', pergunta && pasta('qf') === 'Física');
  await foto('3-confirmacao-d5');
  await avaliar(`[...document.querySelectorAll('dialog[open]')].at(-1).querySelector('[data-a="1"]').click()`);
  await ate(`!document.querySelector('dialog[open]')`, 5000); await espera(500);
  conferir('confirmado, ele vai para a "Química"', pasta('qf') === 'Química', pasta('qf'));
  await desfazer(); await espera(600);
  conferir('e "Desfazer" o devolve à "Física"', pasta('qf') === 'Física', pasta('qf'));

  console.log('Pastas dentro de pastas (01/12/2026): o cartão de uma pasta também se arrasta');
  await galeria();
  await arrastarMouse(fcard('Química'), fcard('Física'));
  await ate(`!document.querySelector(${literalJs(fcard('Química'))})`);
  conferir('a pasta "Química" solta em "Física" vira "Física/Química", com o quadro dela', pasta('qq') === 'Física/Química', pasta('qq'));
  await desfazer(); await ate(`!!document.querySelector(${literalJs(fcard('Química'))})`);
  conferir('e "Desfazer" a devolve ao Início', pasta('qq') === 'Química', pasta('qq'));

  console.log('O menu "Mover para a pasta" continua');
  await galeria();
  await avaliar(`document.querySelector(${literalJs(card('qe') + ' .dots')}).click()`); await espera(300);
  await avaliar(`document.querySelector('#pop [data-a="move"]').click()`); await espera(300);
  await avaliar(`[...document.querySelectorAll('#pop [data-f]')].find(b => b.dataset.f === 'Física').click()`);
  await ate(`!document.querySelector(${literalJs(card('qe'))})`);
  conferir('pelo menu, o quadro vai para a "Física", também com "Desfazer"', pasta('qe') === 'Física' && /Desfazer/.test(await aviso()), `${pasta('qe')} ${await aviso()}`);

  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
