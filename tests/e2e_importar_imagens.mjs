// F4 (26/11/2026): importar imagens (PNG, JPG, WEBP, GIF parado, BMP). Na galeria: uma imagem cria um quadro com ela;
// várias perguntam se vão num quadro só (uma por página) ou num quadro para cada. No quadro: "Inserir PDF, apresentação
// ou imagens" põe cada imagem numa página nova depois da atual. O limite de 50 MB. E o conector de IA: uma imagem WEBP
// fica pendente e vira página quando o professor abre o quadro. Sem janela, só imagens sintéticas.
//   node tests/e2e_importar_imagens.mjs [--raiz <pasta de outra versão>]
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { request } from 'node:http';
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
// BMP de 24 bits, de uma cor só
function bmp(w, h, [r, g, b]) {
  const linha = Math.ceil(w * 3 / 4) * 4, dados = Buffer.alloc(linha * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * linha + x * 3; dados[o] = b; dados[o + 1] = g; dados[o + 2] = r; }
  const cab = Buffer.alloc(54);
  cab.write('BM', 0); cab.writeUInt32LE(54 + dados.length, 2); cab.writeUInt32LE(54, 10); cab.writeUInt32LE(40, 14);
  cab.writeInt32LE(w, 18); cab.writeInt32LE(h, 22); cab.writeUInt16LE(1, 26); cab.writeUInt16LE(24, 28); cab.writeUInt32LE(dados.length, 34);
  return Buffer.concat([cab, dados]);
}
// GIF animado de 2 quadros, 2x2 (só o primeiro quadro deve entrar)
const GIF = Buffer.from('474946383961020002008001000000ffff0000ff21ff0b4e45545343415045322e300301000000' +
  '21f904000a0000002c00000000020002000002028451002101f904000a0000002c0000000002000200000202844c003b', 'hex');

const tmp = pastaTemporaria('giz-imagens-'), DADOS = join(tmp, 'dados'), ARQS = join(tmp, 'arquivos');
mkdirSync(DADOS, { recursive: true }); mkdirSync(ARQS);
const procs = [];
const arq = (nome, dados) => { const p = join(ARQS, nome); writeFileSync(p, dados); return p; };
const quadros = () => readdirSync(DADOS).filter(f => f.endsWith('.json')).map(f => ({ id: f.slice(0, -5), ...JSON.parse(readFileSync(join(DADOS, f), 'utf8')) }));

try {
  const PORTA = await portaLivre(), BASE = `http://127.0.0.1:${PORTA}`;
  procs.push(spawn('python', [join(RAIZ, 'server.py'), '--sem-janela', '--sem-auto-encerrar', '--porta', String(PORTA), '--dados', DADOS], { stdio: 'ignore' }));
  let token = ''; for (let t = 0; t < 150 && !token; t++) { try { token = await codigo(BASE, DADOS); } catch { await espera(100); } }
  const api = (metodo, rota, corpo) => fetch(BASE + rota, { method: metodo, headers: { 'X-Lousa': token, 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined });

  const porta = await portaLivre();
  procs.push(spawn(EDGE, ['--headless=new', `--remote-debugging-port=${porta}`, `--user-data-dir=${join(tmp, 'perfil')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1600,1000', 'about:blank'], { stdio: 'ignore' }));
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
  const ateNode = async (f, ms = 20000) => { const fim = Date.now() + ms; while (Date.now() < fim) { try { if (f()) return true; } catch {} await espera(150); } return false; };
  await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('DOM.enable');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }); await cdp('Page.bringToFront');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await entrarNoNavegador(cdp, BASE, token);
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lousa.abas', '{"ocultas":[],"escolhido":true}'); localStorage.setItem('lousa.ajuda', '{"tourVisto":true}');
    localStorage.setItem('lousa.galeria', '{"vitrine":false,"tam":"M"}'); } catch {}` });
  const EVID = pastaDeEvidencia('e2e_importar_imagens');
  const foto = async nome => writeFileSync(join(EVID, nome + '.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const galeria = async () => {
    await cdp('Page.navigate', { url: 'about:blank' }); await espera(150);
    await cdp('Page.navigate', { url: `${BASE}/#/` }); await ate(`!!document.getElementById('gImportFile') && !document.getElementById('gallery').hidden`); await espera(500);
  };
  const escolher = async (sel, arquivos) => {
    const { root } = await cdp('DOM.getDocument', { depth: 1 });
    const { nodeId } = await cdp('DOM.querySelector', { nodeId: root.nodeId, selector: sel });
    await cdp('DOM.setFileInputFiles', { nodeId, files: arquivos });
  };
  const aviso = () => avaliar(`(() => { const t = document.getElementById('toast'); return t.hidden ? '' : t.textContent; })()`);
  const imagensDe = b => b.items.filter(i => i.type === 'image');
  const ehAsset = src => /^\/assets\/[0-9a-f]{40}\.(png|jpg)$/.test(src || '');
  const assetPng = src => /^\/assets\/[0-9a-f]{40}\.png$/.test(src || '');

  // a imagem WEBP sai do próprio navegador
  await galeria();
  const webpB64 = await avaliar(`(() => { const c = document.createElement('canvas'); c.width = 120; c.height = 80; const x = c.getContext('2d');
    x.fillStyle = '#c50f1f'; x.fillRect(0, 0, 120, 80); return c.toDataURL('image/webp').split(',')[1]; })()`);
  const WEBP = Buffer.from(webpB64, 'base64');
  conferir('o navegador fez um WEBP de verdade', WEBP.subarray(0, 4).toString() === 'RIFF' && WEBP.subarray(8, 12).toString() === 'WEBP');
  const pngA = arq('Mapa do Brasil fictício.png', png(640, 360, [20, 120, 200])), pngB = arq('Retrato fictício.png', png(300, 600, [200, 120, 20]));
  const bmpA = arq('Esquema.bmp', bmp(40, 20, [0, 160, 0])), gifA = arq('Animação.gif', GIF), webpA = arq('Foto.webp', WEBP);

  console.log('Galeria: uma imagem cria um quadro com ela');
  await escolher('#gImportFile', [pngA]);
  await ateNode(() => quadros().some(q => q.title === 'Mapa do Brasil fictício'));
  const q1 = quadros().find(q => q.title === 'Mapa do Brasil fictício');
  conferir('um quadro com a imagem, guardada na pasta de imagens', q1 && imagensDe(q1).length === 1 && ehAsset(imagensDe(q1)[0].src), JSON.stringify(q1?.items?.[0]?.src));

  console.log('Galeria: várias imagens num quadro só, uma por página');
  await galeria();
  await escolher('#gImportFile', [pngA, pngB, bmpA]);
  conferir('com várias imagens, pergunta como importar', await ate(`[...document.querySelectorAll('dialog[open]')].some(d => d.textContent.includes('Como importar as imagens'))`, 10000));
  await foto('1-pergunta');
  await avaliar(`[...document.querySelectorAll('dialog[open] [data-v]')].find(b => b.textContent.includes('uma por página')).click()`);
  await ateNode(() => quadros().some(q => q.layout?.count === 3));
  const q3 = quadros().find(q => q.layout?.count === 3);
  const L = q3?.layout, passo = L ? L.h + L.gap : 0;
  conferir('um quadro de 3 páginas', !!q3 && L.mode === 'pages', JSON.stringify(L));
  conferir('a página tem a proporção da primeira imagem (lado maior 1280)', L && L.w === 1280 && L.h === 720, JSON.stringify(L));
  const im3 = q3 ? imagensDe(q3) : [];
  conferir('uma imagem em cada página, travada e inteira na página', im3.length === 3 && im3.every((i, k) => i.locked && Math.floor((i.y + 1) / passo) === k && i.w <= L.w + 0.5 && i.h <= L.h + 0.5),
    JSON.stringify(im3.map(i => [Math.round(i.y), Math.round(i.w), Math.round(i.h)])));
  conferir('o retrato fica de pé, sem distorcer', im3[1] && Math.abs(im3[1].w / im3[1].h - 0.5) < 0.01, JSON.stringify(im3[1] && [im3[1].w, im3[1].h]));
  conferir('o BMP virou PNG na pasta de imagens', assetPng(im3[2]?.src), im3[2]?.src);

  console.log('Galeria: várias imagens, um quadro para cada');
  await galeria();
  const antes = quadros().length;
  await escolher('#gImportFile', [gifA, webpA]);
  await ate(`[...document.querySelectorAll('dialog[open]')].some(d => d.textContent.includes('Como importar as imagens'))`, 10000);
  await avaliar(`[...document.querySelectorAll('dialog[open] [data-v]')].find(b => b.textContent.includes('para cada')).click()`);
  await ateNode(() => quadros().length === antes + 2);
  const gif = quadros().find(q => q.title === 'Animação'), wb = quadros().find(q => q.title === 'Foto');
  conferir('dois quadros, um para cada', !!gif && !!wb);
  conferir('o GIF entra parado, como PNG', gif && assetPng(imagensDe(gif)[0]?.src), gif && imagensDe(gif)[0]?.src.slice(0, 40));
  conferir('o WEBP entra como PNG', wb && assetPng(imagensDe(wb)[0]?.src), wb && imagensDe(wb)[0]?.src.slice(0, 40));

  console.log('Galeria: imagem acima de 50 MB é recusada');
  const grande = join(ARQS, 'Enorme.png');
  { const fd = openSync(grande, 'w'); writeSync(fd, png(2, 2, [1, 2, 3])); writeSync(fd, Buffer.alloc(1), 0, 1, 50 * 1024 * 1024 + 100); closeSync(fd); }
  await galeria();
  const antes2 = quadros().length;
  await escolher('#gImportFile', [grande]);
  conferir('aviso de "mais de 50 MB" e nenhum quadro novo', await ate(`(document.getElementById('toast').textContent || '').includes('mais de 50 MB')`, 10000) && quadros().length === antes2, await aviso());

  console.log('No quadro: imagens viram páginas novas depois da atual');
  await api('PUT', '/api/boards/aula', { board: { version: 2, title: 'Aula de páginas', background: { color: '#ffffff', pattern: 'none' },
    layout: { mode: 'pages', kind: 's169', w: 1280, h: 720, gap: 48, count: 2 },
    items: [{ id: 't1', type: 'text', text: 'Página 1', x: 100, y: 100, w: 300, size: 32, color: '#000000' },
      { id: 't2', type: 'text', text: 'Página 2', x: 100, y: 768 + 100, w: 300, size: 32, color: '#000000' }] }, revision: 0, criar: true });
  await cdp('Page.navigate', { url: 'about:blank' }); await espera(150);
  await cdp('Page.navigate', { url: `${BASE}/#/b/aula` }); await ate(`window.__lousa?.S?.id === 'aula'`); await espera(800);
  await avaliar(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`);
  conferir('o "Inserir PDF" aceita imagens, várias', await avaliar(`(() => { const i = document.getElementById('slideFile'); return i.multiple && /\\.webp/.test(i.accept) && /\\.bmp/.test(i.accept); })()`));
  await escolher('#slideFile', [pngB, webpA]);
  await ate(`window.__lousa.S.board.layout.count === 4`, 15000);
  const S = await avaliar(`(() => { const S = window.__lousa.S, L = S.board.layout, p = L.h + L.gap; return { n: L.count,
    imgs: S.items.filter(i => i.type === 'image').map(i => ({ pg: Math.floor((i.y + 1) / p), src: i.src, l: !!i.locked })),
    textos: S.items.filter(i => i.type === 'text').map(i => ({ t: i.text, pg: Math.floor((i.y + 1) / p) })), pagina: document.getElementById('pgLabel').textContent }; })()`);
  conferir('4 páginas: as duas imagens nas páginas 2 e 3 (depois da 1, a atual)', S.n === 4 && S.imgs.map(i => i.pg).join() === '1,2' && S.imgs.every(i => i.l), JSON.stringify(S.imgs));
  conferir('o texto da página 2 desceu para a 4', JSON.stringify(S.textos) === JSON.stringify([{ t: 'Página 1', pg: 0 }, { t: 'Página 2', pg: 3 }]), JSON.stringify(S.textos));
  conferir('o WEBP virou PNG', assetPng(S.imgs[1]?.src), S.imgs[1]?.src);
  conferir('a tela foi para a primeira página nova', S.pagina.startsWith('Página 2 '), S.pagina);
  await foto('2-paginas-novas');
  await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 }); await espera(400);
  conferir('um Ctrl+Z desfaz a importação inteira', await avaliar(`window.__lousa.S.board.layout.count === 2 && !window.__lousa.S.items.some(i => i.type === 'image')`));
  // misturar imagem com PDF não vale
  await escolher('#slideFile', [pngA, arq('lista.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'))]);
  conferir('imagem junto com PDF: aviso e nada importado', await ate(`(document.getElementById('toast').textContent || '').includes('Escolha só imagens')`, 8000)
    && await avaliar(`window.__lousa.S.board.layout.count === 2`), await aviso());

  console.log('Conector de IA: WEBP fica pendente e vira página ao abrir o quadro');
  await api('PUT', '/api/agentes', { ligado: true, nivel: 2 });
  const tokAg = readFileSync(join(DADOS, '.agente', 'token'), 'utf8').trim();
  // pelo http do Node, como o conector (o fetch manda Sec-Fetch-Mode, e o canal dos agentes recusa pedido de navegador)
  const imp = await new Promise((res, rej) => {
    const r = request(`${BASE}/api/agente/importar?nome=${encodeURIComponent('Figura da IA.webp')}`, { method: 'POST',
      headers: { 'X-Agente': tokAg, 'Content-Type': 'application/octet-stream', 'Content-Length': WEBP.length } }, resp => {
      let t = ''; resp.setEncoding('utf8'); resp.on('data', d => t += d); resp.on('end', () => { try { res(JSON.parse(t)); } catch (e) { rej(e); } }); });
    r.on('error', rej); r.end(WEBP); });
  conferir('o servidor aceita o WEBP e deixa pendente', imp.tipo === 'imagem' && /WEBP/.test(imp.observacao || ''), JSON.stringify(imp));
  const pendente = () => JSON.parse(readFileSync(join(DADOS, imp.quadro + '.json'), 'utf8')).items.find(i => i.type === 'pendente');
  const pend0 = pendente();
  const guardado = pend0 && join(DADOS, 'agente-pdf', `${pend0.pdf}.webp`);
  conferir('o arquivo ficou guardado ao lado dos PDFs do agente', !!guardado && existsSync(guardado));
  // sair do quadro aberto sem a pergunta "sair da página?" (ela segurava o Page.navigate)
  await avaliar('window.gizFechando = true').catch(() => {});
  await cdp('Page.navigate', { url: 'about:blank' }); await espera(150);
  await cdp('Page.navigate', { url: `${BASE}/#/b/${imp.quadro}` }); await ate(`window.__lousa?.S?.id === ${literalJs(imp.quadro)}`);
  conferir('ao abrir, a imagem vira a página (PNG) e o pendente sai', await ate(`(() => { const S = window.__lousa.S; return !S.items.some(i => i.type === 'pendente')
    && S.items.some(i => i.type === 'image' && /^\\/assets\\/[0-9a-f]{40}\\.png$/.test(i.src)); })()`, 20000),
    await avaliar(`JSON.stringify({ itens: window.__lousa?.S?.items.map(i => i.type + ':' + String(i.src || i.gera || '').slice(0, 30)), aviso: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent,
      faixa: document.querySelector('.pdf-agente-aviso')?.textContent || '', visivel: document.visibilityState })`).catch(e => e.message));
  conferir('o quadro gravado ficou sem o pendente e o arquivo guardado saiu', await ateNode(() => !pendente() && !existsSync(guardado), 20000));

  conferir('nenhum erro na página', !erros.length, erros.join(' | '));
} catch (e) {
  falhas++; console.log('  ✗ parou:', e.message);
} finally {
  for (const p of procs) try { p.kill(); } catch {}
}
console.log(`\n${ok} conferências passaram, ${falhas} falharam`);
process.exit(falhas ? 1 : 0);
