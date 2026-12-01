// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// Pastas dentro de pastas (01/12/2026), na galeria: quadros e pastas antigos abrem iguais; o caminho no alto (Início ›
// A › B) volta a qualquer nível e recebe o que se arrasta; criar pasta dentro da aberta; arrastar quadro e pasta (mouse,
// caneta, dedo); "Mover para a pasta…" com a árvore; nunca dentro dela mesma; o limite de 5 níveis avisa quantos
// sobram e não mexe em nada; renomear leva tudo; remover sobe um nível; pasta para a lixeira volta inteira (e junta com
// confirmação se o caminho foi recriado); pesquisa e contagens. Sem janela (Edge sem janela, dados de teste fictícios).
//   node tests/e2e_pastas_aninhadas.mjs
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

const tmp = pastaTemporaria('giz-aninhadas-'), DADOS = join(tmp, 'dados');
mkdirSync(DADOS, { recursive: true });
// dados antigos sintéticos, gravados direto no disco como uma versão anterior gravava (pasta de um nível só) e já com
// caminhos (como a versão nova grava)
const QUADROS = [['f1', 'Cinemática fictícia', 'Física'], ['f2', 'Dinâmica fictícia', 'Física/2026'], ['f3', 'Lista da Turma A fictícia', 'Física/2026/Turma A'],
  ['q1', 'Química fictícia', 'Química'], ['r1', 'Aula solta 1 fictícia', ''], ['r2', 'Aula solta 2 fictícia', ''], ['d1', 'Fundo fictício', 'N1/N2/N3/N4/N5'],
  ['a1', 'Antigo fictício', 'Disciplina antiga']];
for (const [id, t, p] of QUADROS) writeFileSync(join(DADOS, id + '.json'), JSON.stringify({ version: 2, title: t, background: { color: '#ffffff', pattern: 'none' },
  items: [], updated: 1764000000000, _rev: 1, ...(p ? { folder: p } : {}) }));
const procs = [];

try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  procs.push(spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore' }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  const pasta = id => { try { return JSON.parse(readFileSync(join(DADOS, id + '.json'), 'utf8')).folder || ''; } catch { return null; } };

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
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); await cdp('Page.bringToFront');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
  await entrarNoNavegador(cdp, BASE, token);
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}');
    localStorage.setItem('lousa.galeria', '{"vitrine":false,"tam":"M"}'); } catch {}` });
  const EVID = pastaDeEvidencia('e2e_pastas_aninhadas');
  const foto = async nome => writeFileSync(join(EVID, nome + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const hashDe = p => p ? '#/p/' + encodeURIComponent(p) : '#/';
  const galeria = async (p = '') => {
    await cdp('Page.navigate', { url: 'about:blank' }); await espera(200);
    await cdp('Page.navigate', { url: `${BASE}/${hashDe(p)}` });
    await ate(`!!document.querySelector('#gGrid #gNew')`, 15000); await espera(400);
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
  const ponteiro = async (tipo, de, para, segurar = 0, passos = 10) => {
    const [x0, y0] = await centro(de), [x1, y1] = await centro(para);
    return avaliar(`(async () => { const el = document.elementFromPoint(${x0}, ${y0}), z = ms => new Promise(r => setTimeout(r, ms));
      const ev = (t, x, y, alvo) => alvo.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 7, pointerType: ${literalJs(tipo)},
        isPrimary: true, clientX: x, clientY: y, button: t === 'pointermove' ? -1 : 0, buttons: t === 'pointerup' ? 0 : 1 }));
      ev('pointerdown', ${x0}, ${y0}, el); await z(${segurar});
      for (let k = 1; k <= ${passos}; k++) { ev('pointermove', ${x0} + ${x1 - x0} * k / ${passos}, ${y0} + ${y1 - y0} * k / ${passos}, window); await z(25); }
      ev('pointerup', ${x1}, ${y1}, window); await z(500); return location.hash; })()`);
  };
  const aviso = () => avaliar(`(() => { const t = document.getElementById('toast'); return t.hidden ? '' : t.textContent; })()`);
  const desfazer = () => avaliar(`document.querySelector('#toast .toast-btn').click()`);
  const card = id => `#gGrid .card[data-id="${id}"]`, fcard = nome => `#gGrid .fcard[data-folder="${nome}"]`;
  const pastasVisiveis = () => avaliar(`[...document.querySelectorAll('#gGrid .fcard')].map(f => f.dataset.folder).join(',')`);
  const trilha = () => avaliar(`[...document.querySelectorAll('#gGrid .g-path .g-back, #gGrid .g-path .g-crumb')].map(x => x.textContent.trim()).join(' › ')`);
  const textoDaPasta = nome => avaliar(`document.querySelector(${literalJs(fcard(nome) + ' .d')})?.textContent || ''`);
  const dialogo = () => avaliar(`[...document.querySelectorAll('dialog[open]')].map(d => d.textContent).join(' | ')`);
  const responder = async (texto = null) => {   // OK no diálogo aberto (com texto, para o askText)
    await ate(`!!document.querySelector('dialog[open]')`, 5000);
    if (texto !== null) await avaliar(`(() => { const i = [...document.querySelectorAll('dialog[open]')].at(-1).querySelector('input'); i.value = ${literalJs(texto)}; })()`);
    await avaliar(`[...document.querySelectorAll('dialog[open]')].at(-1).querySelector('[data-a="1"]').click()`);
    await ate(`!document.querySelector('dialog[open]')`, 5000); await espera(500);
  };
  const menuPasta = async (nome, acao) => {
    await avaliar(`document.querySelector(${literalJs(fcard(nome) + ' .dots')}).click()`); await espera(300);
    await avaliar(`document.querySelector('#pop [data-a="${acao}"]').click()`); await espera(300);
  };
  const vazias = () => avaliar(`JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('lousa.folders:')) || 'x') || '[]')`).catch(() => []);

  console.log('Dados antigos e a raiz');
  await galeria();
  conferir('na raiz, só as pastas de cima (Física, Química, N1 e a antiga), não as de dentro', await pastasVisiveis() === 'Disciplina antiga,Física,N1,Química', await pastasVisiveis());
  conferir('a pasta antiga de um nível abre igual, com o quadro dela', await textoDaPasta('Disciplina antiga') === '1 quadro', await textoDaPasta('Disciplina antiga'));
  conferir('o cartão conta os quadros de dentro e as pastas logo abaixo ("3 quadros · 1 pasta")', await textoDaPasta('Física') === '3 quadros · 1 pasta', await textoDaPasta('Física'));
  conferir('os quadros sem pasta continuam na raiz', await avaliar(`[...document.querySelectorAll('#gGrid .card[data-id]')].map(c => c.dataset.id).sort().join(',')`) === 'r1,r2');

  console.log('Abrir 3 níveis e o caminho clicável');
  await avaliar(`document.querySelector(${literalJs(fcard('Física'))}).click()`);
  await ate(`location.hash === ${literalJs(hashDe('Física'))} && !!document.querySelector(${literalJs(fcard('Física/2026'))})`);
  conferir('dentro de Física: a pasta 2026 e o quadro de Física', await pastasVisiveis() === 'Física/2026' && await avaliar(`!!document.querySelector(${literalJs(card('f1'))})`));
  await avaliar(`document.querySelector(${literalJs(fcard('Física/2026'))}).click()`);
  await ate(`!!document.querySelector(${literalJs(fcard('Física/2026/Turma A'))})`);
  await avaliar(`document.querySelector(${literalJs(fcard('Física/2026/Turma A'))}).click()`);
  await ate(`!!document.querySelector(${literalJs(card('f3'))})`);
  conferir('o caminho no alto mostra os 3 níveis', await trilha() === 'Todos os quadros › Física › 2026 › Turma A', await trilha());
  await foto('1-tres-niveis');
  await avaliar(`document.querySelector('#gGrid a.g-crumb[data-folder="Física"]').click()`);
  conferir('tocar em "Física" no caminho volta àquele nível', await ate(`location.hash === ${literalJs(hashDe('Física'))} && !!document.querySelector(${literalJs(card('f1'))})`));

  console.log('Criar pasta dentro da aberta');
  await galeria('Física/2026/Turma A');
  await avaliar(`document.getElementById('gNewFolder').click()`);
  conferir('o pedido de nome diz onde a pasta nasce', (await dialogo()).includes('Nova pasta dentro de "Turma A"'), await dialogo());
  await responder('Provas');
  conferir('a pasta nova abre no 4º nível', await ate(`location.hash === ${literalJs(hashDe('Física/2026/Turma A/Provas'))}`) && await trilha() === 'Todos os quadros › Física › 2026 › Turma A › Provas', await trilha());
  conferir('e fica guardada como pasta vazia', (await vazias()).includes('Física/2026/Turma A/Provas'), JSON.stringify(await vazias()));
  await galeria('Física/2026/Turma A');
  await avaliar(`document.getElementById('gNewFolder').click()`);
  await responder('a/b');
  conferir('nome com "/" é recusado, com aviso', /não pode ter "\/"/.test(await aviso()) && !(await vazias()).some(v => v.includes('a/b')), await aviso());
  await foto('2-quatro-niveis-com-pasta-nova');

  console.log('Limite de 5 níveis (D6)');
  await galeria('N1/N2/N3/N4/N5');
  const antesVazias = JSON.stringify(await vazias());
  await avaliar(`document.getElementById('gNewFolder').click()`); await espera(400);
  conferir('no 5º nível, "Nova pasta" avisa que não cabe e não pergunta nome', /5 níveis/.test(await aviso()) && /Nada foi mudado/.test(await aviso()) && !(await avaliar(`!!document.querySelector('dialog[open]')`)), await aviso());
  conferir('nada mudou', JSON.stringify(await vazias()) === antesVazias);

  console.log('Arrastar quadro e pasta');
  await galeria();
  await arrastarMouse(card('r1'), fcard('Química'));
  await ate(`!document.querySelector(${literalJs(card('r1'))})`);
  conferir('quadro arrastado para a pasta (F3 continua)', pasta('r1') === 'Química', pasta('r1'));
  const destacouPasta = await arrastarMouse(fcard('Química'), fcard('Física'));
  await ate(`!document.querySelector(${literalJs(fcard('Química'))})`);
  conferir('a pasta arrastada (mouse) entra em Física, com o destaque no destino', destacouPasta && pasta('q1') === 'Física/Química' && pasta('r1') === 'Física/Química', `${destacouPasta} ${pasta('q1')} ${pasta('r1')}`);
  conferir('o aviso tem "Desfazer"', /movida para "Física"/.test(await aviso()) && /Desfazer/.test(await aviso()), await aviso());
  await desfazer(); await ate(`!!document.querySelector(${literalJs(fcard('Química'))})`);
  conferir('"Desfazer" devolve a pasta e os quadros', pasta('q1') === 'Química' && pasta('r1') === 'Química', `${pasta('q1')} ${pasta('r1')}`);
  await ponteiro('pen', fcard('Química'), fcard('Física'));
  await ate(`!document.querySelector(${literalJs(fcard('Química'))})`);
  conferir('a caneta arrasta a pasta depois de alguns pixels', pasta('q1') === 'Física/Química', pasta('q1'));
  await desfazer(); await ate(`!!document.querySelector(${literalJs(fcard('Química'))})`);
  await ponteiro('touch', fcard('Química'), fcard('Física'), 0);
  conferir('o dedo que anda logo não arrasta a pasta (é rolagem)', pasta('q1') === 'Química', pasta('q1'));
  await ponteiro('touch', fcard('Química'), fcard('Física'), 600);
  await ate(`!document.querySelector(${literalJs(fcard('Química'))})`);
  conferir('o dedo que segura parado e anda arrasta a pasta', pasta('q1') === 'Física/Química', pasta('q1'));

  console.log('Soltar no caminho do alto');
  await galeria('Física/2026');
  const destacouCaminho = await arrastarMouse(card('f2'), '#gGrid a.g-crumb[data-folder="Física"]');
  await ate(`!document.querySelector(${literalJs(card('f2'))})`);
  conferir('um quadro solto em "Física" no caminho sobe para Física', destacouCaminho && pasta('f2') === 'Física', `${destacouCaminho} ${pasta('f2')}`);
  await galeria('Física');
  await arrastarMouse(fcard('Física/Química'), '#gGrid .g-back');
  await ate(`!document.querySelector(${literalJs(fcard('Física/Química'))})`);
  conferir('uma pasta solta em "Todos os quadros" volta para o Início', pasta('q1') === 'Química', pasta('q1'));

  console.log('Nunca dentro dela mesma');
  await galeria('Física');
  const mesmo = await arrastarMouse(fcard('Física/2026'), '#gGrid b.g-crumb[data-folder="Física"]');
  await espera(400);
  conferir('soltar a pasta na própria mãe não muda nada', !mesmo || pasta('f3') === 'Física/2026/Turma A', pasta('f3'));
  await galeria();
  await menuPasta('Física', 'mover');
  const destinos = await avaliar(`[...document.querySelectorAll('#pop [data-f]')].map(b => b.dataset.f)`);
  conferir('"Mover para a pasta…" mostra a árvore sem a própria pasta nem as de dentro', destinos.includes('N1/N2/N3') && !destinos.some(d => d === 'Física' || d.startsWith('Física/')), JSON.stringify(destinos));
  conferir('a árvore tem os níveis recuados', await avaliar(`(() => { const a = document.querySelector('#pop [data-f="N1"]'), b = document.querySelector('#pop [data-f="N1/N2/N3"]'); return parseFloat(b.style.paddingLeft) > parseFloat(a.style.paddingLeft); })()`));
  await foto('3-arvore-mover');
  // Física tem 4 níveis (Física/2026/Turma A/Provas): dentro de N1/N2/N3 só sobram 2
  await avaliar(`document.querySelector('#pop [data-f="N1/N2/N3"]').click()`); await espera(600);
  conferir('o limite avisa quantos níveis sobram e não mexe em nada', /só sobram 2/.test(await aviso()) && pasta('f1') === 'Física' && pasta('f3') === 'Física/2026/Turma A', await aviso());

  console.log('Renomear, pesquisa e contagem');
  await galeria('Física/2026');
  await avaliar(`document.querySelector('#gGrid a.g-crumb[data-folder="Física"]').click()`); await ate(`!!document.querySelector(${literalJs(fcard('Física/2026'))})`);
  await galeria();
  await menuPasta('Física', 'rename');
  await responder('Física Geral');
  conferir('renomear leva tudo o que está dentro', pasta('f1') === 'Física Geral' && pasta('f2') === 'Física Geral' && pasta('f3') === 'Física Geral/2026/Turma A', `${pasta('f1')} ${pasta('f2')} ${pasta('f3')}`);
  conferir('a pasta vazia de dentro vai junto', (await vazias()).includes('Física Geral/2026/Turma A/Provas'), JSON.stringify(await vazias()));
  await avaliar(`(() => { const s = document.getElementById('gSearch'); s.value = 'turma'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ate(`!!document.querySelector(${literalJs(fcard('Física Geral/2026/Turma A'))})`);
  conferir('a pesquisa acha a pasta funda, com o caminho de cima e a contagem', (await textoDaPasta('Física Geral/2026/Turma A')) === 'Física Geral › 2026 · 1 quadro · 1 pasta', await textoDaPasta('Física Geral/2026/Turma A'));
  conferir('e o quadro dela mostra o caminho', (await avaliar(`document.querySelector(${literalJs(card('f3') + ' .d')})?.textContent || ''`)).includes('Física Geral › 2026 › Turma A'));
  await foto('4-pesquisa');

  console.log('Pasta para a lixeira e de volta (D2)');
  await galeria();
  await menuPasta('Física Geral', 'lixeira');
  conferir('pede confirmação, dizendo quantos quadros e pastas', /3 quadro\(s\) e 3 pasta\(s\) de dentro/.test(await dialogo()), await dialogo());
  await responder();
  conferir('os quadros da pasta e das de dentro foram para a lixeira', pasta('f1') === null && pasta('f2') === null && pasta('f3') === null && !(await vazias()).some(v => v.startsWith('Física Geral')));
  await cdp('Page.navigate', { url: `${BASE}/#/lixeira` }); await espera(300);
  await avaliar(`document.getElementById('gTrash')?.click()`);
  await ate(`!!document.querySelector('#gGrid .trash-pasta')`, 8000);
  conferir('na lixeira, um cartão da pasta inteira, com os quadros dela guardados nele', (await avaliar(`document.querySelector('#gGrid .trash-pasta .d').textContent`)).includes('3 quadros')
    && !(await avaliar(`!!document.querySelector('#gGrid .card.trash')`)), await avaliar(`document.querySelector('#gGrid .trash-pasta').textContent`));
  await foto('5-lixeira-pasta');
  // o professor recria a pasta nesse meio-tempo: restaurar pergunta antes de juntar
  writeFileSync(join(DADOS, 'nv.json'), JSON.stringify({ version: 2, title: 'Nova fictícia', items: [], folder: 'Física Geral' }));
  await avaliar(`document.querySelector('#gGrid .g-restore-pasta').click()`);
  conferir('com o caminho recriado, "Restaurar a pasta" pergunta se junta', await ate(`[...document.querySelectorAll('dialog[open]')].some(d => d.textContent.includes('Juntar as pastas?'))`, 5000));
  await responder();
  await ate(`!document.querySelector('#gGrid .trash-pasta')`, 8000);
  conferir('a pasta volta inteira, cada quadro no mesmo lugar', pasta('f1') === 'Física Geral' && pasta('f2') === 'Física Geral' && pasta('f3') === 'Física Geral/2026/Turma A', `${pasta('f1')} ${pasta('f2')} ${pasta('f3')}`);
  conferir('e a pasta vazia de dentro também', (await vazias()).includes('Física Geral/2026/Turma A/Provas'), JSON.stringify(await vazias()));

  console.log('Remover a pasta (o que tem dentro sobe um nível)');
  await galeria('Física Geral');
  await menuPasta('Física Geral/2026', 'undo');
  await responder();
  conferir('os quadros de 2026 sobem para Física Geral e Turma A também', pasta('f3') === 'Física Geral/Turma A' && (await vazias()).includes('Física Geral/Turma A/Provas'), `${pasta('f3')} ${JSON.stringify(await vazias())}`);
  await foto('6-depois-de-remover');

  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
