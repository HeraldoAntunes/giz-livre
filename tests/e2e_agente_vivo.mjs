// F6, parte 6 (30/11/2026): o agente de IA no quadro aberto (nível 4). A página de verdade (Edge sem janela) com o
// quadro aberto recebe a mudança na hora, numa entrada só do Desfazer, com aviso e o selo "IA conectada"; grava no
// disco; espera o traço do professor acabar; recusa na apresentação (ou pergunta, com o ajuste ligado) e com a IA
// pausada. O agente fala com o servidor pelo http do Node, como o conector.
//   node tests/e2e_agente_vivo.mjs [--raiz <pasta de outra versão>]
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { request } from 'node:http';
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

const tmp = pastaTemporaria('giz-vivo-'), DADOS = join(tmp, 'dados');
mkdirSync(DADOS, { recursive: true });
const procs = [];

try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  // o PDF exportado pelo agente (parte 5) vai para dentro da pasta do teste, nunca para os Documentos de verdade
  const EXPORTADOS = join(tmp, 'exportados');
  procs.push(spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS],
    { stdio: 'ignore', env: { ...process.env, GIZ_EXPORTAR_BASE: EXPORTADOS } }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  const pagina = (metodo, rota, corpo) => fetch(BASE + rota, { method: metodo, headers: { 'X-Lousa': token, 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined });
  await pagina('PUT', '/api/agentes', { ligado: true, nivel: 4 });
  const tokAg = readFileSync(join(DADOS, '.agente', 'token'), 'utf8').trim();
  // o agente: pelo http do Node, sem os cabeçalhos de navegador que o canal dos agentes recusa
  const agente = (metodo, rota, corpo) => new Promise((res, rej) => {
    const dados = corpo ? Buffer.from(JSON.stringify(corpo)) : null;
    const r = request(`${BASE}/api/agente/${rota}`, { method: metodo, headers: { 'X-Agente': tokAg, 'Content-Type': 'application/json', ...(dados ? { 'Content-Length': dados.length } : {}) } }, resp => {
      let t = ''; resp.setEncoding('utf8'); resp.on('data', d => t += d); resp.on('end', () => { try { res({ status: resp.statusCode, ...JSON.parse(t) }); } catch (e) { rej(e); } }); });
    r.setTimeout(60000, () => r.destroy(new Error('sem resposta do servidor')));
    r.on('error', rej); r.end(dados || undefined); });
  const criado = await agente('POST', 'quadros', { titulo: 'Aula ao vivo', formato: 's169', paginas: 2 });
  const bid = criado.quadro;
  const disco = () => JSON.parse(readFileSync(join(DADOS, bid + '.json'), 'utf8'));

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
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}'); } catch {}
    Element.prototype.requestFullscreen = function () { return Promise.resolve(); };` });
  const EVID = pastaDeEvidencia('e2e_agente_vivo');
  const foto = async nome => writeFileSync(join(EVID, nome + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await cdp('Page.navigate', { url: `${BASE}/#/b/${bid}` });
  await ate(`window.__lousa?.S?.id === ${literalJs(bid)}`); await espera(1200);
  await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);
  const itensNaTela = () => avaliar(`window.__lousa.S.items.map(i => i.text || i.type)`);
  const aviso = () => avaliar(`(() => { const t = document.getElementById('toast'); return t.hidden ? '' : t.textContent; })()`);
  // a página precisa ter perguntado na fila pelo menos uma vez (ela pergunta logo ao abrir o quadro)
  await espera(1500);

  console.log('O agente escreve no quadro aberto');
  const r1 = await agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'texto', texto: 'Função afim: f(x) = ax + b', pagina: 1, x: 80, y: 80 },
    { tipo: 'nota', texto: 'Lembrar: a é a inclinação', pagina: 1, x: 700, y: 80, largura: 260 }] });
  conferir('o agente recebe "ao vivo" e a revisão gravada pela página', r1.status === 200 && r1.ao_vivo === true && Number.isInteger(r1.revisao), JSON.stringify(r1));
  conferir('o texto e a nota aparecem na hora', JSON.stringify(await itensNaTela()).includes('Função afim') && JSON.stringify(await itensNaTela()).includes('Lembrar'), JSON.stringify(await itensNaTela()));
  conferir('o aviso diz o que a IA fez e tem Desfazer', /A IA acrescentou 2 itens/.test(await aviso()) && await avaliar(`!!document.querySelector('#toast .toast-btn')`), await aviso());
  conferir('o selo "IA conectada" aparece, com Pausar', await avaliar(`(() => { const s = document.getElementById('iaSelo'); return !!s && /IA conectada/.test(s.textContent) && /Pausar/.test(s.textContent); })()`));
  conferir('a página gravou no disco', await ateNode(() => disco().items.some(i => i.text === 'Função afim: f(x) = ax + b'), 10000));
  await foto('1-ia-escreveu');
  await tecla('z', 'KeyZ', 90, 2); await espera(400);
  conferir('um Ctrl+Z tira os dois (uma entrada só do Desfazer)', !JSON.stringify(await itensNaTela()).includes('Função afim') && !JSON.stringify(await itensNaTela()).includes('Lembrar'), JSON.stringify(await itensNaTela()));
  await tecla('y', 'KeyY', 89, 2); await espera(400);

  console.log('Nunca no meio de um traço do professor');
  await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close()); document.getElementById('pop').hidden = true`);
  await avaliar(`document.querySelector('#inkbar [data-tool="pen0"]').click()`); await espera(300);
  await avaliar(`document.getElementById('pop').hidden = true`);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 300, y: 500, button: 'left', buttons: 1, clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 340, y: 520, button: 'left', buttons: 1 });
  conferir('o traço do professor começou', (await avaliar(`window.__lousa.action?.type || ''`)) === 'draw', await avaliar(`JSON.stringify({ acao: window.__lousa.action?.type, ferramenta: document.querySelector('#inkbar .on, #inkbar .active')?.dataset.tool })`));
  const pedido = agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'texto', texto: 'Durante o traço', pagina: 1, x: 80, y: 300 }] });
  await espera(1500);
  conferir('com o traço em andamento, a mudança espera', !JSON.stringify(await itensNaTela()).includes('Durante o traço'));
  for (let k = 1; k <= 6; k++) await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 340 + 30 * k, y: 520 + 5 * k, button: 'left', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 520, y: 550, button: 'left', buttons: 0, clickCount: 1 });
  const r2 = await pedido;
  const depois = await avaliar(`window.__lousa.S.items.map(i => i.type === 'stroke' ? 'traço' : i.text || i.type)`);
  conferir('soltou a caneta: o traço e o texto da IA ficam os dois', r2.status === 200 && depois.includes('traço') && depois.includes('Durante o traço'), JSON.stringify([r2.status, depois]));

  console.log('Editar e apagar no quadro aberto (leva 2)');
  const idDurante = await avaliar(`window.__lousa.S.items.find(i => i.text === 'Durante o traço')?.id`);
  const re = await agente('POST', `quadros/${bid}/editar`, { mudancas: [{ id: idDurante, texto: 'Durante o traço (corrigido)' }] });
  conferir('editar no quadro aberto: muda na hora', re.status === 200 && re.ao_vivo && JSON.stringify(await itensNaTela()).includes('Durante o traço (corrigido)'), JSON.stringify(re));
  const ra = await agente('POST', `quadros/${bid}/apagar_itens`, { ids: [idDurante] });
  conferir('apagar no quadro aberto: some na hora', ra.status === 200 && !JSON.stringify(await itensNaTela()).includes('Durante o traço'), JSON.stringify(ra));
  conferir('e o aviso diz que a IA tirou', /A IA tirou 1 item/.test(await aviso()), await aviso());
  await tecla('z', 'KeyZ', 90, 2); await espera(400);
  conferir('um Ctrl+Z devolve o item apagado pela IA', JSON.stringify(await itensNaTela()).includes('Durante o traço (corrigido)'));

  console.log('Leva 3: tabela e número no quadro aberto, e o PDF');
  const rt = await agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'tabela', linhas: [['x', 'y'], ['1', '2']], cabecalho: true, pagina: 2, x: 100, y: 100, largura: 300 },
    { tipo: 'numero', pagina: 2, x: 600, y: 120 }] });
  conferir('tabela e número entram na hora no quadro aberto', rt.status === 200 && rt.ao_vivo, JSON.stringify(rt));
  conferir('o número vira o carimbo de verdade (o mesmo dos Números)', await ate(`window.__lousa.S.items.some(i => i.type === 'image' && i.carimbo?.n === 1 && String(i.src).startsWith('data:image/svg'))`, 8000),
    await avaliar(`JSON.stringify(window.__lousa.S.items.filter(i => i.carimbo || i.gera === 'numero').map(i => ({ t: i.type, g: i.gera, c: i.carimbo, s: String(i.src || '').slice(0, 30) })))`));
  const rp = await agente('POST', `quadros/${bid}/exportar_pdf`, { pasta: 'Documentos', subpasta: 'Aulas' });
  const pdfArq = join(EXPORTADOS, 'Documentos', 'Aulas', 'Aula ao vivo.pdf');
  conferir('exportar_pdf: a janela desenha o PDF e ele fica na pasta escolhida', rp.status === 200 && existsSync(pdfArq) && readFileSync(pdfArq).subarray(0, 5).toString() === '%PDF-', JSON.stringify(rp));

  console.log('Marcadores seguem as páginas no quadro aberto (pedido da gestão, 30/11)');
  const rm = await agente('POST', `quadros/${bid}/marcar`, { nome: 'Exercício', pagina: 2 });
  conferir('marcar no quadro aberto: a fitinha aparece na hora', rm.status === 200 && rm.ao_vivo
    && await ate(`(window.__lousa.S.board.marcadores || []).some(m => m.id === ${literalJs(rm.marcador || '')} && m.pagina === 2)`, 8000), JSON.stringify(rm));
  const mkDisco = () => (disco().marcadores || []).find(m => m.id === rm.marcador);
  conferir('e fica gravada', await ateNode(() => mkDisco()?.pagina === 2, 10000), JSON.stringify(mkDisco()));
  const rpg = await agente('POST', `quadros/${bid}/mexer_paginas`, { acao: 'mover', pagina: 2, para: 1 });
  conferir('mover a página 2 para a 1 com o quadro aberto', rpg.status === 200 && rpg.ao_vivo, JSON.stringify(rpg));
  const mkTela = () => avaliar(`(window.__lousa.S.board.marcadores || []).find(m => m.id === ${literalJs(rm.marcador || '')})?.pagina`);
  conferir('o marcador vai junto na tela (página 1)', await ate(`(window.__lousa.S.board.marcadores || []).find(m => m.id === ${literalJs(rm.marcador || '')})?.pagina === 1`, 8000), String(await mkTela()));
  conferir('e no arquivo', await ateNode(() => mkDisco()?.pagina === 1, 10000), JSON.stringify(mkDisco()));
  conferir('o aviso diz que levou os marcadores junto', /marcadores junto/.test(await aviso()), await aviso());
  await tecla('z', 'KeyZ', 90, 2); await espera(500);
  conferir('Ctrl+Z: o marcador volta para a página 2, na tela e no arquivo', await ate(`(window.__lousa.S.board.marcadores || []).find(m => m.id === ${literalJs(rm.marcador || '')})?.pagina === 2`, 8000)
    && await ateNode(() => mkDisco()?.pagina === 2, 10000), JSON.stringify([await mkTela(), mkDisco()?.pagina]));

  console.log('Pausar');
  await avaliar(`document.querySelector('#iaSelo [data-a="pausa"]').click()`); await espera(200);
  const r3 = await agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'texto', texto: 'Com a IA pausada', pagina: 1, x: 80, y: 400 }] });
  conferir('pausada, a IA é recusada com o motivo e nada muda', r3.status === 409 && /pausou/.test(r3.erro) && !JSON.stringify(await itensNaTela()).includes('pausada'), JSON.stringify(r3));
  conferir('o selo mostra "IA pausada" e "Retomar"', await avaliar(`/IA pausada/.test(document.getElementById('iaSelo').textContent) && /Retomar/.test(document.getElementById('iaSelo').textContent)`));
  await avaliar(`document.querySelector('#iaSelo [data-a="pausa"]').click()`); await espera(200);

  console.log('Apresentação (decisão D4)');
  await avaliar(`document.getElementById('bPresent').click()`); await ate(`document.getElementById('board').classList.contains('present')`);
  const r4 = await agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'texto', texto: 'Na apresentação', pagina: 1, x: 80, y: 450 }] });
  conferir('apresentando: recusa, com o motivo', r4.status === 409 && /apresentando/.test(r4.erro) && !JSON.stringify(await itensNaTela()).includes('Na apresentação'), JSON.stringify(r4));
  await pagina('PUT', '/api/agentes', { ligado: true, nivel: 4, apresentacao: true });
  const pedido5 = agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'texto', texto: 'Permitido na apresentação', pagina: 1, x: 80, y: 450 }] });
  conferir('com o ajuste ligado, a pergunta aparece na tela', await ate(`!!document.querySelector('.ia-pergunta')`, 8000));
  await foto('2-pergunta-na-apresentacao');
  await avaliar(`document.querySelector('.ia-pergunta [data-a="sim"]').click()`);
  const r5 = await pedido5;
  conferir('Permitir: a mudança entra', r5.status === 200 && JSON.stringify(await itensNaTela()).includes('Permitido na apresentação'), JSON.stringify(r5));
  const t0 = Date.now();
  const r6 = await agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'texto', texto: 'Sem resposta', pagina: 1, x: 80, y: 500 }] });
  conferir('sem resposta, a pergunta some em 15 s e vale como recusa', r6.status === 409 && Date.now() - t0 >= 14000 && !(await avaliar(`!!document.querySelector('.ia-pergunta')`)), JSON.stringify([r6.status, Date.now() - t0]));
  await pagina('PUT', '/api/agentes', { ligado: true, nivel: 4, apresentacao: false });
  await tecla('Escape', 'Escape', 27); await espera(400);

  console.log('Nível 3: o quadro aberto continua recusado');
  await pagina('PUT', '/api/agentes', { ligado: true, nivel: 3 });
  const r7 = await agente('POST', `quadros/${bid}/itens`, { itens: [{ tipo: 'texto', texto: 'Nível 3', pagina: 1, x: 80, y: 550 }] });
  conferir('recusa citando o nível 4', r7.status === 409 && /nível 4/.test(r7.erro), JSON.stringify(r7));

  console.log('D2: voltar à versão antes da IA, pela galeria');
  await pagina('PUT', '/api/agentes', { ligado: true, nivel: 4 });
  const c2 = await agente('POST', 'quadros', { titulo: 'Quadro fechado da IA' });
  const r8 = await agente('POST', `quadros/${c2.quadro}/itens`, { itens: [{ tipo: 'texto', texto: 'Primeira frase' }, { tipo: 'texto', texto: 'Segunda frase' }] });
  const r9 = await agente('POST', `quadros/${c2.quadro}/apagar_itens`, { ids: [r8.itens_criados[0]] });
  const textos2 = () => JSON.parse(readFileSync(join(DADOS, c2.quadro + '.json'), 'utf8')).items.map(i => i.text);
  conferir('quadro fechado: a IA apagou um item', r9.status === 200 && JSON.stringify(textos2()) === '["Segunda frase"]', JSON.stringify([r9, textos2()]));
  await avaliar('window.gizFechando = true').catch(() => {});
  await cdp('Page.navigate', { url: 'about:blank' }); await espera(200);
  await cdp('Page.navigate', { url: `${BASE}/#/` });
  await ate(`!!document.querySelector('#gGrid .card[data-id=${literalJs(c2.quadro)}]')`);
  await avaliar(`document.querySelector('#gGrid .card[data-id=${literalJs(c2.quadro)}] .dots').click()`); await espera(300);
  conferir('o ⋯ do quadro mostra "Voltar à versão antes da IA"', await avaliar(`!!document.querySelector('#pop [data-a="versoes"]')`));
  await avaliar(`document.querySelector('#pop [data-a="versoes"]').click()`);
  conferir('a lista de versões aparece', await ate(`[...document.querySelectorAll('dialog[open]')].some(d => d.textContent.includes('Voltar à versão antes da IA'))`, 8000));
  await foto('3-versoes-da-ia');
  await avaliar(`[...document.querySelectorAll('dialog[open] [data-v]')][0].click()`);
  conferir('escolhida a mais nova, o item apagado volta', await ateNode(() => JSON.stringify(textos2()) === '["Primeira frase","Segunda frase"]', 10000), JSON.stringify(textos2()));

  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
