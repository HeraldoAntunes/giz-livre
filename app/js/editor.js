// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// Editor do quadro: ferramentas, entrada (caneta/toque/mouse), seleção, régua, histórico e salvamento
//
// Índice (procure pelos marcadores "// ===== <seção> ====="):
//   inicialização · desenho (camadas estática e de sobreposição) · régua · barra de ferramentas ·
//   histórico e salvamento (autosave, token, gravação de emergência) · vista (zoom/pan) ·
//   entrada do ponteiro (caneta/toque/mouse: onDown/onMove/onUp) · embelezar escrita · seleção ·
//   texto e notas · imagens e colar · teclado · menu / exportação · páginas (caderno A4 / slides) ·
//   ferramentas de professor (transferidor, compasso, cortina, holofote, lupa, fórmula, biblioteca, escrita→texto) ·
//   plotar função
//
// Estado principal: S = { id, board, items, view }. Os itens são imutáveis: toda edição cria objeto novo e passa
// por commit(items, layout?), que alimenta o desfazer. `action` guarda o gesto em andamento (draw, erase, lasso…).
// window.__lousa expõe S/pending/action só para testes automatizados.
import * as R from './render.js';
import { atrasoDeGravacao } from './salvar.js';
import { passoDaSeta, pontoDeColar } from './vista.js';
import { INTENSIDADES, OPACIDADE_PADRAO, opacidade, reto } from './marcatexto.js';
import { esconder, revelarProximo, revelarItem, quantosEscondidos } from './revelar.js';
import { paradas, vistaDaCaixa } from './paradas.js';
import { saveBoard, saveThumb, newId, download, safeName, readImageFile, tokenHeader, serverInfo, wfetch, listarMarcadores, mudarMarcadores, loadBoard, conferirSessao, quandoRenovarSessao } from './api.js';
import * as MK from './marcadores.js';
import * as NT from './notas.js';
import { ICON, penIcon } from './icons.js';
import { fillIcons, toast, showPop, hidePop, confirmBox, choiceBox, infoBox, aboutBox, esc, askText, tempoAviso, ritmoAvisos, mudarRitmoAvisos } from './ui.js';
import { VERSION } from './version.js';
import { DEFAULT_TABLET, openTabletSettings, pressureKind, pressureState, PRESSAO_INICIAL, ocrAviso } from './tablet.js';
import { createStabilizer, smoothPts, resampleN } from './stabilizer.js';
import { beautify, canBeautify, restoreOriginal, box as ptsBox } from './beautify.js';
import * as PAPER from './paper.js';
const { PAPERS, ANCHORED, SIZE: PAPER_SIZE, CELL } = PAPER;
import { compile as compileFn, plotStrokes, fitFrame, faixaY, axesStrokes, animatedCurve, drawPolylines, fmtNum } from './plot.js';
import { AREAS as FN_AREAS, modelo as fnModelo, valoresPadrao } from './fnmodels.js';
import * as PG from './pages.js';
import * as CB from './carimbo.js';
import { paginasEscolhidas, slideItems, uploadAsset, slidesFromPdf, slidesFromImages, isImagem } from './importer.js';
import { toggleTimer, timerOpen, toggleClock, clockOpen, closeFloating, formulaImage, validateLatex, previewLatex, recognizeInk, draggable } from './tools.js';
import { svgDataUrl } from './library.js';
import { ESPECIAIS } from './especiais.js';   // elementos didáticos coloridos (menu Formas → Especiais)
import { initBars, placeAll as placeBars, resetBars, resetBar, recolhivelDeNovo } from './bars.js';
import { GROUPS as SHAPE_GROUPS, ALL_SHAPES, shapeSvg, shapeById, temTexto } from './shapelib.js';
import { gruposVisiveis, areasVisiveis, escolherDisciplinas, abasOcultas, disciplinasEmDestaque } from './disciplinas.js';
import { temPendentes, pdfsPendentes, hidratarPendentes, aplicarTrocas, painelAgentes } from './agente.js';
import { passoDaFolha, origemDaFolha, encaixar, giroPreso, escalaEncaixada } from './encaixe.js';
import * as ESQ from './esquadro.js';
import { toggleCalc, calcOpen, closeCalc } from './calc.js';
import { abrirAjuda, fecharAjuda, ajudaAberta, iniciarTour, tourDaPrimeiraVez, tourEmAndamento, encerrarTour } from './ajuda.js';

const PALETTE = ['#000000', '#7a7574', '#ffffff', '#e81224', '#f7630c', '#ffb900', '#fff100', '#8cbd18',
  '#16c60c', '#0b6a0b', '#00b7c3', '#0078d4', '#1b3a8c', '#886ce4', '#e3008c', '#8e562e'];
const HL_PALETTE = ['#fff100', '#ffb900', '#8cbd18', '#16c60c', '#00b7c3', '#4cc2ff', '#ff8cd9', '#f7630c'];
const NOTE_COLORS = ['#fff7a8', '#ffd3a6', '#ffc8dd', '#d9c9ff', '#c4e3ff', '#c9f2c7'];
const NOTA_FS = 24;   // tamanho da letra de uma nota nova, em pixels da tela no zoom em que ela foi criada
const TAMANHOS = [16, 24, 32, 48, 72, 96];   // tamanhos prontos de texto e de nota (A− e A+ andam 20% de cada vez)
const BG_COLORS = ['#ffffff', '#f5f5f5', '#fdf6e3', '#e9f3ec', '#20402f', '#2d2d30', '#14213d', '#000000'];
const PEN_WIDTHS = [1.5, 3, 5, 8, 12];
const ZOOM_MAX = 16;   // a lupa amplia até 8x por cima de um slide já ampliado
// lupa: quanto a área escolhida amplia (o retângulo tem 1/x da tela); o último nível fica guardado
const LUPA_NIVEIS = [1.5, 2, 3, 4, 6, 8];
// aviso que aparece ao desfazer: desligado de fábrica, porque cobria o quadro no meio da aula
const AVISO_DESFAZER = [['off', 'Desligado'], ['curto', 'Curto (1 s, só o texto)'], ['normal', 'Normal (5 s, com botão Refazer ou Desfazer)']];
// D8: quanto tempo os avisos ficam na tela (multiplica os 3 s dos comuns e os 5 s dos que têm botão)
const RITMO_AVISOS = [['curto', 'Curto (cerca de 2 s e 3 s)'], ['normal', 'Normal (3 s e 5 s com botão)'], ['longo', 'Longo (6 s e 10 s com botão)']];
// nomes das cores (dica e leitor de tela)
const COR_NOME = {
  '#000000': 'Preto', '#7a7574': 'Cinza', '#ffffff': 'Branco', '#e81224': 'Vermelho', '#f7630c': 'Laranja', '#ffb900': 'Âmbar',
  '#fff100': 'Amarelo', '#8cbd18': 'Verde-limão', '#16c60c': 'Verde', '#0b6a0b': 'Verde-escuro', '#00b7c3': 'Turquesa',
  '#0078d4': 'Azul', '#1b3a8c': 'Azul-marinho', '#886ce4': 'Roxo', '#e3008c': 'Magenta', '#8e562e': 'Marrom',
  '#4cc2ff': 'Azul-claro', '#ff8cd9': 'Rosa', '#f5f5f5': 'Cinza-claro', '#fdf6e3': 'Creme', '#e9f3ec': 'Verde-claro',
  '#20402f': 'Lousa verde', '#2d2d30': 'Grafite', '#14213d': 'Azul-noite', '#fff7a8': 'Amarelo', '#ffd3a6': 'Pêssego',
  '#ffc8dd': 'Rosa', '#d9c9ff': 'Lilás', '#c4e3ff': 'Azul-claro', '#c9f2c7': 'Verde-claro',
};
const corNome = c => COR_NOME[String(c).toLowerCase()] || c;
const HL_WIDTHS = [12, 20, 30, 44, 64, 90];
// ponteiro laser configurável: cor, tamanho, tempo do rastro e formato
const LASER_PAD = { cor: '#e81224', tam: 1, rastro: 900, forma: 'ponto' };
const LASER_CORES = ['#e81224', '#16c60c', '#0078d4', '#ffb900', '#886ce4', '#e3008c', '#000000', '#ffffff'];
const LASER_RASTROS = [['Sem rastro', 0], ['Curto', 450], ['Normal', 900], ['Longo', 2500], ['Muito longo', 6000]];
const LASER_FORMAS = [['ponto', 'Ponto brilhante'], ['anel', 'Anel'], ['mira', 'Mira'], ['seta', 'Seta']];
const lz = () => ({ ...LASER_PAD, ...(cfg.laser || {}) });
const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; };
const DEFAULT_TOOLS = {
  pen0: { color: '#000000', width: 3, arrow: false },
  pen1: { color: '#e81224', width: 3, arrow: false },
  pen2: { color: '#0078d4', width: 3, arrow: false },
  pen3: { color: '#16c60c', width: 3, arrow: false },
  highlighter: { color: '#fff100', width: 20 },
  // canetas e marca-textos extras: aparecem na barra quando o professor os adiciona
  pen4: { color: '#f7630c', width: 3, arrow: false }, pen5: { color: '#886ce4', width: 3, arrow: false },
  pen6: { color: '#8e562e', width: 3, arrow: false }, pen7: { color: '#7a7574', width: 3, arrow: false },
  hl2: { color: '#4cc2ff', width: 20 }, hl3: { color: '#ff8cd9', width: 20 },
};
const MAX_PENS = 8, MAX_HLS = 3;
// estojos: conjuntos de canetas que o professor troca conforme a aula
const PEN_KEYS = ['pen0', 'pen1', 'pen2', 'pen3', 'pen4', 'pen5', 'pen6', 'pen7', 'highlighter', 'hl2', 'hl3'];
const giz = c => ({ color: c, width: 6, arrow: false, style: 'giz' });   // canetas da lousa verde já vêm com o estilo Giz
const tr = (color, width = 3, extra = {}) => ({ color, width, arrow: false, ...extra });
const comBase = over => ({ ...Object.fromEntries(PEN_KEYS.map(k => [k, DEFAULT_TOOLS[k]])), ...over });
// fundo: cor do quadro; folha: tipo de folha. A textura 'lousa' ficou só como opção no menu Folha e fundo.
const ESTOJOS_FABRICA = [
  { id: 'padrao', nome: 'Padrão (quadro branco)', tools: comBase({}), nPens: 4, nHls: 1 },
  { id: 'quadro-negro', nome: 'Lousa verde (giz)', fundo: '#20402f', nPens: 5, nHls: 1,
    tools: comBase({ pen0: giz('#f4f1e8'), pen1: giz('#ffe36e'), pen2: giz('#8fd3ff'), pen3: giz('#ff9fb2'), pen4: giz('#a8e6a1'), highlighter: { color: '#fff100', width: 20 } }) },
  // mais 5 estojos de fábrica
  { id: 'ardosia', nome: 'Ardósia (giz na lousa cinza)', fundo: '#2e3436', nPens: 5, nHls: 1,
    tools: comBase({ pen0: giz('#f2f2ee'), pen1: giz('#ffd166'), pen2: giz('#ff9a76'), pen3: giz('#7fc8f8'), pen4: giz('#c3f584') }) },
  { id: 'projetor', nome: 'Projetor (traço grosso)', nPens: 5, nHls: 1,
    tools: comBase({ pen0: tr('#000000', 5), pen1: tr('#d50000', 5), pen2: tr('#0047ab', 5), pen3: tr('#00873e', 5), pen4: tr('#e65100', 5), highlighter: { color: '#fff100', width: 30 } }) },
  { id: 'cores-seguras', nome: 'Cores seguras (daltonismo)', nPens: 6, nHls: 1,
    tools: comBase({ pen0: tr('#000000'), pen1: tr('#0072b2'), pen2: tr('#d55e00'), pen3: tr('#009e73'), pen4: tr('#e69f00'), pen5: tr('#cc79a7'), highlighter: { color: '#f0e442', width: 20 } }) },
  { id: 'tecnico', nome: 'Desenho técnico (traço fino)', nPens: 5, nHls: 1,
    tools: comBase({ pen0: tr('#000000', 1.5), pen1: tr('#0050a0', 1.5), pen2: tr('#c50f1f', 1.5), pen3: tr('#000000', 3), pen4: tr('#7a7574', 1.5), highlighter: { color: '#fff100', width: 12 } }) },
  { id: 'caderno', nome: 'Caderno (lápis, marcador e aquarela)', folha: 'notebook', nPens: 6, nHls: 1,
    tools: comBase({ pen0: tr('#3c3c3c', 3, { style: 'pencil' }), pen1: tr('#b71c1c', 3, { style: 'pencil' }),
      pen2: tr('#1565c0', 5, { style: 'marker', nib: 30 }), pen3: tr('#2e7d32', 5, { style: 'marker', nib: 30 }),
      pen4: tr('#f9a825', 12, { style: 'watercolor' }), pen5: tr('#8e24aa', 12, { style: 'watercolor' }) }) },
];
const estojos = () => [...ESTOJOS_FABRICA, ...(cfg.estojos || [])];
const canetasAtuais = () => ({ tools: Object.fromEntries(PEN_KEYS.map(k => [k, structuredClone(cfg.tools[k])])), nPens: cfg.nPens || 4, nHls: cfg.nHls || 1 });
const mesmaCor = (a, b) => PEN_KEYS.every(k => a.tools[k]?.color === b.tools[k]?.color && a.tools[k]?.width === b.tools[k]?.width);
const RULER_LEN = 1000, RULER_TH = 96; // px de tela

let cfg = loadCfg();
let S = null;            // {id, board, items, view}
let tool = cfg.tool || 'pen0';
let undoStack = [], redoStack = [];
let sel = new Set();
let action = null;
let ruler = null;        // {x, y, angle} — centro em coordenadas de mundo, ângulo em graus
let laser = [];          // [{x,y,t}]
let pilhaVoltar = [], voltando = false;   // A1: slides de onde saiu cada salto por marcador (ver voltarSlide)
let editing = null;      // {id, isNew}
let clipboard = null;
let shapeKind = 'rect';
let penSeen = false, spaceDown = false;
let penPress = PRESSAO_INICIAL, ocrAvisado = false;   // pressão dos traços (painel Caneta) e aviso do idioma da escrita→texto
const pointers = new Map();
let cv, ctx, ov, octx, W = 0, H = 0, dpr = 1;
let raf = 0, needStatic = false, needOverlay = false;
let saveTimer = 0, saving = false, savePending = false, pendenteDesde = null;   // pendenteDesde: 1ª mudança não gravada
let dirtyVer = 0, savedVer = 0, retryTimer = 0, thumbTimer = 0;
const failedSnaps = new Map(); // última edição não confirmada de CADA quadro
let onBack = () => {};
let hover = null;        // posição do ponteiro (tela) para o cursor da borracha
let pendingBeauty = [], beautyTimer = 0, beautyAnim = null; // embelezar escrita

function loadCfg() {
  try {
    const c = JSON.parse(localStorage.getItem('lousa.cfg') || '{}');
    const tablet = { ...DEFAULT_TABLET, ...(c.tablet || {}) };
    // 1.0.2: embelezar automático volta a desligado uma vez (o professor liga se quiser; o botão da seleção continua)
    if ((c.migr || 0) < 2) tablet.beautify = false;
    // 1.2.2: barra do professor aberta à direita, com o nome embaixo de cada ícone (uma vez; depois vale a escolha)
    if ((c.migr || 0) < 3) { c.teachBar = true; c.teachSide = 'dir'; c.teachNames = true; }
    // 1.10.0: o catálogo de formas passa a abrir na vitrine das áreas (uma vez; depois vale a última aba escolhida)
    if ((c.migr || 0) < 4) c.shapeTab = '__vitrine';
    // 1.17.3: nomes nas barras laterais em modo automático (só ícones em tela baixa ou estreita; retorno da aula de 04/11/2026)
    if ((c.migr || 0) < 5) c.barNomes = 'auto';
    return { ...c, tools: { ...structuredClone(DEFAULT_TOOLS), ...(c.tools || {}) }, tool: c.tool, inkShape: !!c.inkShape,
      shapeFill: !!c.shapeFill, tablet, migr: 5 };
  } catch { return { tools: structuredClone(DEFAULT_TOOLS), inkShape: false, tablet: { ...DEFAULT_TABLET }, teachBar: true, teachSide: 'dir', barNomes: 'auto', migr: 5 }; }
}
function saveCfg() {
  try { localStorage.setItem('lousa.cfg', JSON.stringify({ ...cfg, tool })); } catch {}
}

const $ = id => document.getElementById(id);
const toWorld = (sx, sy) => ({ x: (sx - S.view.x) / S.view.zoom, y: (sy - S.view.y) / S.view.zoom });
const toScreen = (wx, wy) => ({ x: wx * S.view.zoom + S.view.x, y: wy * S.view.zoom + S.view.y });
const byId = id => S.items.find(i => i.id === id);
// camada de rascunho (versão simples): o que se escreve com o modo ligado ganha camada 'rascunho';
// com o rascunho oculto, esses itens não aparecem, não são tocados, apagados nem exportados (continuam salvos)
let noRascunho = false, imagemNoRascunho = false;
let ultimoToque = null;   // último ponto do quadro tocado pela caneta (ou mouse, ou dedo), para o Ctrl+V (P61 C)
// escondido até a aula (campo `revelar`, P61 A): fora do quadro até ser revelado, como o rascunho oculto
// a nota do professor (P64 i) também: nunca aparece no quadro, só no painel Notas e na janela das notas
const oculto = it => it.revelar != null || NT.ehNota(it) || (it.camada === 'rascunho' && !!S?.board.rascunhoOculto);
let verEscondidos = false;   // contorno tracejado dos escondidos, só para preparar (desliga ao apresentar)
const visiveis = () => S.items.filter(i => !oculto(i));
const isPen = t => t.startsWith('pen');
const isHl = t => t === 'highlighter' || /^hl\d$/.test(t);   // marca-texto principal e os extras (hl2, hl3)

// ================= inicialização =================
export function initEditor() {
  cv = $('cv'); ctx = cv.getContext('2d');
  ov = $('ov'); octx = ov.getContext('2d', { desynchronized: true }); // baixa latência para o traço ao vivo
  R.setImageLoadHandler(() => requestRender());
  R.setImageErrorHandler(() => vigiarSessao());
  quandoRenovarSessao(() => R.tentarImagensDeNovo());   // código novo: as imagens que falharam vão de novo já
  addEventListener('resize', resize);

  ov.addEventListener('pointerdown', onDown);
  ov.addEventListener('pointermove', onMove);
  ov.addEventListener('pointerup', onUp);
  ov.addEventListener('pointercancel', onUp);
  ov.addEventListener('pointerleave', () => { hover = null; requestRender(false); });
  ov.addEventListener('wheel', onWheel, { passive: false });
  ov.addEventListener('contextmenu', e => e.preventDefault());
  ov.addEventListener('dblclick', onDblClick);

  montaCanetas();
  montaDrawBar();
  montaRascBar();
  $('bCollapseAll').onclick = () => setClean(true);
  document.querySelectorAll('#inkbar [data-tool]:not(.pen)').forEach(b => b.addEventListener('click', () => toolClick(b)));
  $('tRuler').onclick = toggleRuler;
  $('tInkShape').onclick = () => inkShapePop($('tInkShape'));
  $('tBeautify').onclick = () => beautyPop($('tBeautify'));
  $('tPaper').onclick = () => bgPop($('tPaper'));
  $('tRascunho').onclick = () => { cfg.rascBar = !cfg.rascBar; saveCfg(); montaRascBar(); };
  $('tTools').onclick = () => toolsPop($('tTools'));
  initStrip();
  initPagesUI();
  // imagem pronta vinda das caixas flutuantes (ex.: calendário do mês, 'Pôr no quadro')
  addEventListener('giz:inserir-imagem', e => inserirImagemPronta(e.detail));
  addEventListener('giz:flutuante-fechou', () => { syncTeachBar(); syncPresentBar(); });
  document.querySelectorAll('#createbar [data-create]').forEach(b => b.addEventListener('click', () => createClick(b)));
  document.querySelectorAll('#selbar [data-sel]').forEach(b => b.addEventListener('click', () => selAction(b.dataset.sel, b)));

  $('bBack').onclick = async () => { await flush(); onBack(); };
  $('bUndo').onclick = undo;
  $('bRedo').onclick = redo;
  $('bFull').onclick = toggleFullscreen;
  $('bHelp').onclick = () => (ajudaAberta() ? fecharAjuda() : abreAjuda());
  $('bShowBars').onclick = () => setClean(false);
  $('bMenu').onclick = () => openMenu($('bMenu'));
  $('bTitle').addEventListener('change', () => { S.board.title = $('bTitle').value.trim() || 'Sem título'; $('bTitle').title = S.board.title; document.title = S.board.title + ' — Giz Livre'; scheduleSave(); });
  $('bTitle').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); e.stopPropagation(); });
  $('zIn').onclick = () => zoomAt(W / 2, H / 2, S.view.zoom * 1.25);
  $('zOut').onclick = () => zoomAt(W / 2, H / 2, S.view.zoom / 1.25);
  $('zLabel').onclick = () => zoomAt(W / 2, H / 2, 1);
  $('zFit').onclick = fitView;
  $('zLens').onclick = () => toggleZoomLens();
  // imagemNoRascunho: o botão Imagem da barra do rascunho abriu o seletor (P64 h)
  $('imgFile').addEventListener('change', async e => { const r = imagemNoRascunho; imagemNoRascunho = false; await insertFiles([...e.target.files], undefined, r); e.target.value = ''; });

  const te = $('textEdit');
  te.addEventListener('blur', commitText);
  te.addEventListener('input', sizeTextEditor);
  te.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') te.blur();
  });

  document.addEventListener('lousa:cfg', () => { if (S) syncToolbar(); });
  document.addEventListener('lousa:layoutPadrao', () => { if (S) layoutPadrao(); });
  addEventListener('keydown', onKey);
  addEventListener('keyup', e => { if (e.code === 'Space') { spaceDown = false; setCursor(); } });
  // janela perdeu o foco com Espaço segurado (ExpressKey/Alt+Tab): solta o "mover quadro"
  function resetInput() { spaceDown = false; pointers.clear(); if (S) setCursor(); }
  addEventListener('paste', onPaste);
  ov.addEventListener('dragover', e => e.preventDefault());
  ov.addEventListener('drop', async e => {
    e.preventDefault();
    const todos = [...e.dataTransfer.files];
    const doc = todos.find(f => /\.(pdf|pptx?|ppsx?|pps|potx|odp|otp|key)$/i.test(f.name));   // PDF/apresentação arrastado vira páginas
    if (doc) return importSlidesIntoBoard(doc);
    const files = todos.filter(f => f.type.startsWith('image/'));
    if (files.length) await insertFiles(files, toWorld(e.clientX, e.clientY));
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { flush(); resetInput(); } });
  addEventListener('pagehide', emergencySave);
  addEventListener('beforeunload', e => { if (!window.gizFechando && hasUnsavedChanges()) { e.preventDefault(); e.returnValue = ''; } });
  addEventListener('blur', resetInput);
  ov.addEventListener('lostpointercapture', e => { if (pointers.has(e.pointerId)) onUp(e); });
  fillIcons($('board'));
  initBars();
}

export function openBoard(id, board, back) {
  onBack = back;
  notasPagina = -1; notaPendente = false;   // o painel Notas lê de novo no quadro novo
  ultimoToque = null;   // o toque era de outro quadro: colar sem tocar neste vai para o meio (Ordem 21)
  movendoMarcador = null;   // "Mudar de lugar no quadro" era do quadro de antes
  const pending = failedSnaps.get(id);
  // gravação pendente: o conteúdo é o desta janela, mas os marcadores do disco podem ser mais novos (Ordem 26)
  if (pending) board = (board?._mkv || 0) > (pending.board._mkv || 0)
    ? { ...pending.board, marcadores: board.marcadores, _mkv: board._mkv } : pending.board;
  board.background = { color: '#ffffff', pattern: 'none', ...(board.background || {}) };
  let view = board.view && isFinite(board.view.zoom) && board.view.zoom > 0 ? { ...board.view } : null;
  if (view) view.zoom = Math.max(0.1, Math.min(ZOOM_MAX, view.zoom));
  // limpeza: textos vazios deixados por versões antigas
  const items = (Array.isArray(board.items) ? board.items : []).filter(i => !(i.type === 'text' && !String(i.text || '').trim()));
  S = { id, board, items, view };
  itensGravados = pending ? null : items;   // o conteúdo que está no disco (D1: reconciliar um conflito só de vista)
  dadosGravados = pending ? null : dadosDoQuadro(board);
  dirtyVer = pending?.ver || 0; savedVer = pending ? -1 : 0;
  if (pending) pending.state = S;
  undoStack = []; redoStack = []; sel = new Set(); action = null; ruler = null; laser = []; editing = null; noRascunho = false; paradaAtual = -1;
  stopPlotAnim(); spotOff();
  $('bTitle').value = board.title === 'Sem título' ? '' : board.title;
  $('bTitle').title = board.title;
  $('bStatus').textContent = pending ? (pending.conflict ? 'Conflito de edição — exporte como .lousa' : 'Alterações ainda não salvas') : '';
  $('bStatus').classList.toggle('err', !!pending);
  resize();
  if (!S.view) { S.view = { x: 0, y: 0, zoom: 1 }; if (PG.isPages(S.board)) goToPage(0); else fitView(); } else updateZoomLabel();
  setPresent(false);
  updatePageBar();
  syncToolbar();
  updateUndo();
  aplicarNomesBarras(true);   // também refaz a barra do professor
  montaRascBar();
  placeBars();
  requestRender();
  if (temPendentes(items)) hidratarAoAbrir(S);
  if (board.novo) {
    delete board.novo;
    const ini = board.estojo && estojos().find(e => e.id === board.estojo);
    delete board.estojo;
    scheduleSave();   // grava sem as marcas de quadro novo
    if (ini) usarEstojo(ini, false);
    else if (!mesmaCor(canetasAtuais(), ESTOJOS_FABRICA[0])) perguntaCanetas();
  }
  tourDaPrimeiraVez();   // balões de orientação no primeiro quadro (uma vez só; dá para desligar na ajuda)
}

function abreAjuda(tema = null) { abrirAjuda({ tema, atalhos: showKeys, tour: iniciarTour }); }

// quadro novo com canetas trocadas: pergunta discreta (some sozinha), sem travar o professor
function perguntaCanetas() {
  document.querySelector('.estojo-aviso')?.remove();
  const el = document.createElement('div');
  el.className = 'estojo-aviso';
  el.innerHTML = `<span>Quadro novo: as canetas continuam como no último quadro.</span>
    <button class="btn" data-a="manter">Manter</button><button class="btn" data-a="padrao">Voltar ao padrão</button><button class="btn" data-a="estojo">Estojos…</button>`;
  $('board').appendChild(el);
  const fecha = () => { el.remove(); clearTimeout(t); };
  const t = setTimeout(fecha, tempoAviso('botao'));   // aviso com botões: 5 s no ritmo normal (D8; antes 12 s)
  el.querySelector('[data-a="manter"]').onclick = fecha;
  el.querySelector('[data-a="padrao"]').onclick = () => { fecha(); usarEstojo(ESTOJOS_FABRICA[0], false); };
  el.querySelector('[data-a="estojo"]').onclick = () => { fecha(); estojoPop(document.querySelector('#inkbar .estojo-btn')); };
}

// troca as canetas pelas do estojo; comFundo: também muda a cor do fundo do quadro (se o estojo tiver uma)
function usarEstojo(e, comFundo = true) {
  for (const k of PEN_KEYS) if (e.tools[k]) cfg.tools[k] = structuredClone(e.tools[k]);
  cfg.nPens = e.nPens || 4; cfg.nHls = e.nHls || 1; cfg.estojoAtual = e.id;
  if (!isPen(tool) && !isHl(tool)) tool = 'pen0';
  // o fundo muda ANTES de redesenhar a barra (a cor mostrada de cada caneta depende de a lousa ser escura).
  // Estojo sem fundo próprio, saindo de um fundo de estojo (lousa verde, ardósia…), volta ao quadro branco.
  // a folha do estojo segue a mesma opção; ao sair, só volta a lisa se a folha atual veio de um estojo
  // (bg.folhaEstojo); folha escolhida à mão fica.
  const bg = S.board.background, alvo = {};
  if (e.fundo) { alvo.color = e.fundo; if (e.textura) alvo.textura = e.textura; }
  else if (estojos().some(x => x.fundo && x.fundo === bg.color)) alvo.color = '#ffffff';
  if (e.folha) {
    if (bg.pattern !== e.folha) {
      alvo.pattern = e.folha;
      if (PAPER.ANCHORED.has(e.folha)) { const c = toWorld(W / 2, H / 2); alvo.origin = { x: Math.round(c.x), y: Math.round(c.y) }; }
    }
    alvo.folhaEstojo = e.folha;
  } else if (bg.folhaEstojo) {
    if (bg.pattern === bg.folhaEstojo) alvo.pattern = 'none';
    alvo.folhaEstojo = undefined;
  }
  const muda = Object.keys(alvo).some(k => bg[k] !== alvo[k]);
  if (muda && (comFundo || S.items.length === 0)) {
    undoStack.push(histEntry()); redoStack = [];
    S.board.background = { ...bg, ...alvo };
    if (!S.board.background.folhaEstojo) delete S.board.background.folhaEstojo;
    updateUndo(); requestRender(); scheduleSave();
  }
  saveCfg(); montaCanetas(); syncToolbar();
  toast(`Estojo: ${e.nome}`);
}

// gancho de depuração (testes automatizados)
window.__lousa = { get S() { return S; }, get pending() { return pendingBeauty; }, get action() { return action; }, get sel() { return sel; }, get bitmaps() { return R.bitmapsGuardados(); }, imagens: () => R.estadoDasImagens().filter(i => i.ok).length,
  painel: () => ({ vis: [...panelVis].sort((a, b) => a - b), cache: thumbCache.size, ocupado: panelOcupado,
    topo: [0, 1, 2].map(i => { const g = thumbCache.get(i)?.canvas, b = document.querySelector(`#ppList .pthumb[data-i="${i}"]`)?.firstChild;
      const px = c => { try { return [...c.getContext('2d').getImageData(c.width / 4 | 0, c.height / 2 | 0, 1, 1).data].join(','); } catch (e) { return e.name; } };
      return { guardada: !!g, mesma: g === b, pxGuardada: g ? px(g) : null, pxCartao: b ? px(b) : null, w: b?.width, h: b?.height }; }) }) };

export function isOpen() { return !!S && !$('board').hidden; }
// quadro aberto nesta janela (o ping avisa o servidor, para um agente de IA não gravar nele)
export function openBoardId() { return isOpen() ? S.id : null; }
// há edição ainda não confirmada pelo programa? (vai no ping: com isso, o programa não se encerra sozinho)
export function temPendente() { return failedSnaps.size > 0 || !!(S && (dirtyVer !== savedVer || saveTimer || saving)); }

// conteúdo deixado por um agente de IA (fórmula, gráfico) chega ao abrir o quadro: troca os pendentes pelos itens
// reais sem passo de Desfazer (é a chegada do conteúdo, não uma edição) e salva
// V1 (pacote 1.18): PDF importado por um agente de IA. O arquivo ficou guardado no programa; aqui o pdf.js desenha as
// páginas, como na importação manual, numa entrada só do Desfazer. Se o professor fechar o quadro antes do fim, nada se
// perde: o pendente continua no quadro e o desenho recomeça na próxima abertura
// 01/12/2026 (aviso "Failed to fetch" no PC do professor): o PDF que o agente acabou de gravar pode estar preso por um
// instante (OneDrive sincronizando, antivírus verificando). A leitura tenta de novo algumas vezes; se não der, o aviso diz
// o que fazer, nunca o erro cru do navegador, e o pendente fica no quadro para a próxima abertura
const ESPERAS_PDF_AGENTE = [800, 2000, 4000];
async function lerPdfDoAgente(arquivo) {
  for (let n = 0; ; n++) {
    let r = null;
    try { r = await wfetch('/api/pdf-pendente/' + arquivo); } catch (e) { if (n >= (globalThis.gizSemNovaTentativa ? 0 : ESPERAS_PDF_AGENTE.length)) throw new FalhaPdfAgente('rede'); }
    if (r?.ok) return r.blob();
    if (r && r.status === 404) throw new Error('o arquivo do PDF não está mais no computador');
    if (r && r.status !== 503 && r.status < 500) throw new Error('não consegui ler o PDF');
    if (n >= (globalThis.gizSemNovaTentativa ? 0 : ESPERAS_PDF_AGENTE.length)) throw new FalhaPdfAgente(r ? 'preso' : 'rede');
    await new Promise(ok => setTimeout(ok, ESPERAS_PDF_AGENTE[n]));
  }
}
class FalhaPdfAgente extends Error {}
const AVISO_PDF_AGENTE_DEPOIS = 'Não consegui ler agora o PDF que o agente de IA importou (o arquivo pode estar sendo sincronizado pelo OneDrive ou verificado pelo antivírus). Nada se perdeu: feche este quadro e abra de novo daqui a um minuto, que as páginas são desenhadas então.';

async function montarPdfsDoAgente(alvo) {
  const lista = pdfsPendentes(alvo.items);
  if (!lista.length) return;
  const aviso = $('board').appendChild(Object.assign(document.createElement('div'), { className: 'pdf-agente-aviso' }));
  const diz = t => { aviso.textContent = t; };
  diz('Desenhando as páginas do PDF que o agente de IA importou… Pode continuar: se fechar o quadro antes, nada se perde.');
  try {
    for (const p of lista) {
      // F4 (26/11/2026): também imagem WEBP, GIF ou BMP (o servidor não converte), que vira uma página
      const img = ['webp', 'gif', 'bmp'].includes(p.imagem) ? p.imagem : null, arquivo = p.pdf + (img ? '.' + img : '');
      const file = new File([await lerPdfDoAgente(arquivo)], p.nome || (img ? 'agente.' + img : 'agente.pdf'), { type: img ? 'image/' + img : 'application/pdf' });
      const { size, srcs, sizes } = img ? await slidesFromImages([file], m => { if (S === alvo) diz(m + ' (imagem do agente de IA)'); })
        : await slidesFromPdf(file, m => { if (S === alvo) diz(m + ' (PDF do agente de IA)'); }, Array.isArray(p.paginas) ? p.paginas : null);
      if (S !== alvo) return;   // fechou o quadro: o pendente fica e volta na próxima abertura
      if (!srcs.length) throw new Error('nenhuma das páginas pedidas existe no PDF');
      const resto = S.items.filter(i => i.id !== p.id);
      const L0 = S.board.layout, sozinho = p.modo === 'novo' && !resto.length;
      let L, items;
      if (sozinho) {   // quadro novo do agente: o tamanho da página vem do PDF
        L = PG.makeLayout('custom', srcs.length, size);
        items = slideItems(L, srcs, 0, sizes);
      } else {
        const inicio = Math.min(PG.MAX_PAGINAS ?? 500, L0.count);
        L = { ...L0, count: Math.min(PG.MAX_PAGINAS ?? 500, L0.count + srcs.length) };
        items = [...resto, ...slideItems(L, srcs.slice(0, L.count - inicio), inicio, sizes)];
      }
      commit(items, L);
      refreshPanel?.();
      updatePageBar();
      if (sozinho) goToPage(0);
      // o PDF guardado sai depois que o quadro sem o pendente chegou ao disco (o servidor confere que ninguém o espera)
      flush().then(ok => ok && wfetch('/api/pdf-pendente/' + arquivo, { method: 'DELETE' })).catch(() => {});
      toast(img ? 'A imagem do agente de IA virou página do quadro' : `${srcs.length} página(s) do PDF do agente de IA no quadro`, 'comum');
    }
  } catch (e) {
    // "Failed to fetch" (TypeError do navegador) também é falha de leitura passageira: o mesmo aviso, sem o texto cru
    if (S === alvo) toast(e instanceof FalhaPdfAgente || e instanceof TypeError ? AVISO_PDF_AGENTE_DEPOIS
      : 'Não foi possível desenhar o PDF do agente de IA: ' + e.message + '. O quadro continua como estava; abra-o de novo para tentar outra vez.', 'grave');
  } finally { aviso.remove(); }
}

// ================= F6, parte 6 (30/11/2026): o agente de IA no quadro aberto (nível 4) =================
// A mudança chega pronta do servidor (itens novos, mudados e tirados; páginas, título, fundo) e entra numa entrada só
// do Desfazer, nunca no meio de um traço, arrasto ou texto do professor. Na apresentação, recusa (decisão D4 do
// professor); com o ajuste "perguntar na apresentação" ligado, pergunta na tela e a pergunta some em 15 s. O selo "IA
// conectada" aparece enquanto o agente trabalha e tem Pausar.
let iaPausada = false, iaVistaEm = 0, iaSeloTimer = 0;
function resumoDaMudanca(m) {
  const n = k => (m?.[k] || []).length, partes = [];
  if (n('novos')) partes.push(`acrescentou ${n('novos') === 1 ? '1 item' : n('novos') + ' itens'}`);
  if (n('mudados')) partes.push(`mudou ${n('mudados') === 1 ? '1 item' : n('mudados') + ' itens'}`);
  if (n('tirados')) partes.push(`tirou ${n('tirados') === 1 ? '1 item' : n('tirados') + ' itens'}`);
  const antes = S?.board.layout?.count, depois = m?.layout?.count;
  if (typeof depois === 'number' && typeof antes === 'number' && depois !== antes) partes.push(depois > antes ? `pôs ${depois - antes} página(s)` : `tirou ${antes - depois} página(s)`);
  if (typeof m?.title === 'string') partes.push('mudou o título');
  if (m?.marcadores?.depois?.length || m?.marcadores?.antes?.length) partes.push('levou os marcadores junto');
  return 'A IA ' + (partes.join(', ') || 'mexeu no quadro');
}
function syncSeloIA() {
  let el = $('iaSelo');
  const ativo = iaPausada || Date.now() - iaVistaEm < 120000;
  if (!ativo || !S || present) { el?.remove(); return; }
  if (!el) {
    el = Object.assign(document.createElement('div'), { id: 'iaSelo', className: 'ia-selo' });
    el.setAttribute('role', 'status');
    $('board').appendChild(el);
  }
  el.innerHTML = `<span class="ia-ponto${iaPausada ? ' pausada' : ''}"></span><span>${iaPausada ? 'IA pausada' : 'IA conectada'}</span>
    <button class="btn" data-a="pausa">${iaPausada ? 'Retomar' : 'Pausar'}</button>`;
  el.querySelector('[data-a="pausa"]').onclick = () => { iaPausada = !iaPausada; iaVistaEm = Date.now(); syncSeloIA();
    toast(iaPausada ? 'Agente de IA pausado: ele não mexe neste quadro até você retomar' : 'Agente de IA retomado', 'comum'); };
  clearTimeout(iaSeloTimer);
  if (!iaPausada) iaSeloTimer = setTimeout(syncSeloIA, 120000 - (Date.now() - iaVistaEm) + 50);
}
// pergunta na tela durante a apresentação (só com o ajuste ligado); some sozinha em 15 s, como recusa
function perguntarIA(texto) {
  return new Promise(res => {
    const el = Object.assign(document.createElement('div'), { className: 'ia-pergunta' });
    el.setAttribute('role', 'alertdialog');
    el.innerHTML = `<span>${esc(texto)}. Permitir?</span><button class="btn primary" data-a="sim">Permitir</button><button class="btn" data-a="nao">Agora não</button>`;
    $('board').appendChild(el);
    const fim = v => { clearTimeout(t); el.remove(); res(v); }, t = setTimeout(() => fim(false), 15000);
    el.querySelector('[data-a="sim"]').onclick = () => fim(true);
    el.querySelector('[data-a="nao"]').onclick = () => fim(false);
  });
}
export async function aplicarMudancaDaIA(cmd, perguntarNaApresentacao = false) {
  const alvo = S;
  if (!alvo || alvo.id !== cmd?.quadro) return { erro: 'o quadro não está mais aberto na tela' };
  if (iaPausada) return { erro: 'o professor pausou o agente de IA no Giz Livre; tente mais tarde' };
  iaVistaEm = Date.now(); syncSeloIA();
  const m = cmd.mudanca || {};
  if (present) {
    if (!perguntarNaApresentacao) return { erro: 'o professor está apresentando; tente de novo depois da apresentação' };
    if (!await perguntarIA(resumoDaMudanca(m))) return { erro: 'o professor não permitiu durante a apresentação' };
  }
  // espera o gesto do professor acabar (no máximo 10 s): a mudança nunca entra no meio de um traço
  const ate = Date.now() + 10000;
  while ((action || editing) && Date.now() < ate && S === alvo) await new Promise(r => setTimeout(r, 100));
  if (S !== alvo) return { erro: 'o quadro foi fechado' };
  if (action || editing) return { erro: 'o professor está desenhando ou escrevendo agora; tente de novo em alguns segundos' };
  const tirar = new Set(Array.isArray(m.tirados) ? m.tirados : []);
  const mudar = new Map((Array.isArray(m.mudados) ? m.mudados : []).filter(i => i && typeof i.id === 'string' && (R.itemValido(i) || i.type === 'pendente')).map(i => [i.id, i]));
  const novos = (Array.isArray(m.novos) ? m.novos : []).filter(i => i && typeof i.id === 'string' && (R.itemValido(i) || i.type === 'pendente'));
  const items = [...S.items.filter(i => !tirar.has(i.id)).map(i => mudar.get(i.id) || i), ...novos];
  const L = m.layout && typeof m.layout === 'object' && m.layout.mode === 'pages' && Number.isFinite(m.layout.count) ? m.layout : undefined;
  const resumo = resumoDaMudanca(m);
  const rasc = noRascunho; noRascunho = false;   // o que a IA põe não vai para o rascunho do professor
  try { commit(items, L); } finally { noRascunho = rasc; }
  // marcadores que seguem as páginas (apagar, duplicar ou mover página): o mesmo caminho do professor
  // (marcadoresSeguem), com gravação própria e na mesma entrada do Desfazer; o "antes" é o que esta janela tem
  if (m.marcadores && (Array.isArray(m.marcadores.antes) || Array.isArray(m.marcadores.depois))) {
    const ids = new Set((m.marcadores.antes || []).map(x => x?.id));
    if ([...ids].some(id => !marcadoresDoQuadro().some(x => x.id === id))) {   // um marcador que esta janela não conhecia
      try { const r = await listarMarcadores(); marcadoresRecebidos(r.marcadores.filter(x => x.quadro === S.id).map(({ quadro: _q, titulo: _t, pasta: _p, ...x }) => x)); } catch {}
    }
    const aqui = marcadoresDoQuadro().filter(x => ids.has(x.id));
    const depois = (m.marcadores.depois || []).filter(x => x && typeof x.id === 'string' && Number.isFinite(x.cx) && Number.isFinite(x.cy));
    const mk = { antes: aqui, depois };
    const topo = undoStack[undoStack.length - 1];
    if (topo) topo.mk = mk;
    trocarMarcadores(mk.antes, mk.depois);
  }
  if (typeof m.title === 'string' && m.title.trim()) { S.board.title = m.title.trim().slice(0, 200); $('bTitle').value = S.board.title; }
  if (m.background && typeof m.background === 'object' && typeof m.background.color === 'string') S.board.background = { ...S.board.background, ...m.background };
  if (L) { refreshPanel?.(); updatePageBar(); }
  requestRender();
  toast(resumo + '. Ctrl+Z desfaz', 'botao', { label: 'Desfazer', fn: undo });
  await hidratarAoAbrir(alvo);   // fórmulas, gráficos e formas chegam como pendentes, como ao abrir um quadro
  if (S !== alvo) return { ok: true };
  const gravou = await flush();
  return gravou ? { ok: true, revisao: S.board._rev } : { ok: true };
}

async function hidratarAoAbrir(alvo) {
  await montarPdfsDoAgente(alvo);
  if (S !== alvo || !temPendentes(alvo.items.filter(i => !(i.type === 'pendente' && i.gera === 'pdf')))) return;
  const meas = document.createElement('canvas').getContext('2d');
  const medir = (t, s, f = 'Segoe UI') => { meas.font = `${s}px "${f}"`; return meas.measureText(t).width; };
  if (alvo.items.some(i => i.type === 'pendente' && i.gera !== 'pdf')) toast('Montando as fórmulas e gráficos que o agente de IA deixou…', 'comum');
  let r;
  try {
    r = await hidratarPendentes(alvo.items, {
      validar: validateLatex, newId, medir, escuro: R.isDark(alvo.board.background.color), layout: alvo.board.layout,
      formula: async (latex, color, size) => { const { blob, w, h } = await formulaImage(latex, color, size); return { src: await uploadAsset(blob), w, h }; },
      formaSrc: (lib, tint) => { const m = shapeSvg(lib, tint); return m ? svgDataUrl(m.svg) : null; },
    });
  } catch (e) { return toast('Não foi possível montar o conteúdo do agente: ' + e.message, 'grave'); }
  if (S !== alvo || !r.trocas.size) return;
  // o professor pode ter mexido enquanto as imagens eram geradas: troca por id no estado atual e no histórico
  S.items = aplicarTrocas(S.items, r.trocas);
  for (const h of [...undoStack, ...redoStack]) h.items = aplicarTrocas(h.items, r.trocas);
  changedSemHistorico();
  const qtos = r.chegaram === 1 ? '1 item do agente de IA chegou' : `${r.chegaram} itens do agente de IA chegaram`;
  if (r.chegaram) toast(r.erros ? `${qtos}; ${r.erros} com erro (texto vermelho com o código)` : `${qtos} ao quadro`, 'comum');
}

// ================= desenho =================
function resize() {
  if (!cv) return;
  dpr = devicePixelRatio || 1;
  W = innerWidth; H = innerHeight;
  for (const c of [cv, ov]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  if (S) { aplicarNomesBarras(); syncFitas(); }   // modo automático: a janela mudou de tamanho
  requestRender();
}

export function requestRender(stat = true) {
  if (stat) needStatic = true;
  needOverlay = true;
  if (!raf) raf = requestAnimationFrame(frame);
}
// redesenha só um retângulo do mundo (borracha): com muitos traços, refazer a tela inteira a cada quadro travava
let dirtyRect = null;
function requestDirty(b) {
  if (!dirtyRect) { dirtyRect = { ...b }; }
  else {
    const d = dirtyRect, x = Math.min(d.x, b.x), y = Math.min(d.y, b.y);
    dirtyRect = { x, y, w: Math.max(d.x + d.w, b.x + b.w) - x, h: Math.max(d.y + d.h, b.y + b.h) - y };
  }
  if (!raf) raf = requestAnimationFrame(frame);
}

function frame() {
  raf = 0;
  if (!S) return;
  const part = !needStatic && dirtyRect;
  if (needStatic) drawStatic();
  else if (part) drawStatic(dirtyRect);
  dirtyRect = null;
  if (needOverlay) drawOverlay();
  if (strip && (needStatic || needOverlay || part)) drawStrip();
  needStatic = needOverlay = false;
  if (laser.length) requestRender(false);
  if (beautyAnim) requestRender();
  // animação de função tocando: pede o próximo quadro aqui (o pedido feito durante o desenho era zerado acima,
  // e a curva só andava quando o mouse provocava outro desenho)
  if (plotAnim && plotAnim.tPausa == null && plotAnim.manual == null) requestRender(false);
}

// malha da folha no ponto y (no caderno, a da página onde está a seleção)
function grade(y) {
  const bg = S.board.background, L = S.board.layout;
  return { passo: passoDaFolha(bg), o: origemDaFolha(bg, PG.isPages(S.board) ? PG.pageRect(L, PG.pageIndexAt(L, y)) : null) };
}

// encaixe: grade ao mover e aumentar; giro preso em passos
function encaixePop(anchor) {
  const E = cfg.encaixe || {};
  showPop(anchor, `
    <h4>Mover e aumentar</h4>
    <div class="seg"><button data-g="0" class="${E.grade ? '' : 'on'}">Livre</button><button data-g="1" class="${E.grade ? 'on' : ''}">Na grade da folha</button></div>
    <h4>Girar</h4>
    <div class="seg">${[[0, 'Livre'], [15, 'De 15°'], [45, 'De 45°']].map(([v, n]) =>
      `<button data-r="${v}" class="${(E.giro || 0) === v ? 'on' : ''}">${n}</button>`).join('')}</div>
    <small class="tb-nota">Nas folhas sem malha (lisa, pautada…), a grade é invisível, de 20 em 20 px.</small>`, p => {
    const muda = o => { cfg.encaixe = { ...cfg.encaixe, ...o }; saveCfg(); syncToolbar(); hidePop(); encaixePop(anchor); };
    p.querySelectorAll('[data-g]').forEach(x => x.onclick = () => muda({ grade: x.dataset.g === '1' }));
    p.querySelectorAll('[data-r]').forEach(x => x.onclick = () => muda({ giro: +x.dataset.r }));
  });
}

function previewItem(it) {
  if (action?.type === 'transform' && sel.has(it.id)) {
    const a = action;
    return R.transformItem(it, a.dx, a.dy, a.s, a.ox, a.oy);
  }
  if (action?.type === 'rotate' && sel.has(it.id)) return R.rotateItem(it, action.ang, action.cx, action.cy);
  return it;
}

const endsAt = (pc, pts) => pc[pc.length - 3] === pts[pts.length - 3] && pc[pc.length - 2] === pts[pts.length - 2];
const pieceCache = new WeakMap(); // pedaço da borracha parcial → item estável (o contorno fica em cache no render)
function drawStatic(clip) {
  const v = S.view;
  // lousa escura (verde, preta…): barras em grafite para não ofuscar no projetor
  $('board').classList.toggle('fundo-escuro', R.isDark(S.board.background.color));
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (clip) {
    const a = toScreen(clip.x, clip.y);
    const x0 = Math.floor(a.x) - 2, y0 = Math.floor(a.y) - 2;
    ctx.beginPath();
    ctx.rect(x0, y0, Math.ceil(clip.w * v.zoom) + 5, Math.ceil(clip.h * v.zoom) + 5);
    ctx.clip();
  }
  if (PG.isPages(S.board)) PG.drawPages(ctx, S.board, v, W, H);
  else R.drawBackground(ctx, S.board.background, v, W, H);
  // a captura ao vivo aparece por um "buraco" aberto depois do fundo e das imagens travadas (páginas de PDF,
  // capturas congeladas) e antes do resto: o vídeo fica atrás do canvas e os riscos vêm por cima
  let furo = !!cena?.rect;
  const abreFuro = () => { furo = false; const r = cena.rect; ctx.clearRect(r.x, r.y, r.w, r.h); };
  if (furo) posCena();
  const darkBg = R.isDark(S.board.background.color);
  R.setDarkBackground(darkBg);
  // fundo escuro com PDF: sobre a página do PDF (branca) a tinta preta não vira branca
  const L = S.board.layout, slides = darkBg && PG.isPages(S.board) ? PG.slidePages(L, S.items) : null;
  ctx.setTransform(dpr * v.zoom, 0, 0, dpr * v.zoom, dpr * v.x, dpr * v.y);
  const vis = clip ? { x: clip.x - 3 / v.zoom, y: clip.y - 3 / v.zoom, w: clip.w + 6 / v.zoom, h: clip.h + 6 / v.zoom }
    : { x: -v.x / v.zoom, y: -v.y / v.zoom, w: W / v.zoom, h: H / v.zoom };
  const erased = action?.type === 'erase' ? action.erased : null;
  let ta = 1;
  if (beautyAnim) { ta = (performance.now() - beautyAnim.t0) / 160; if (ta >= 1) { beautyAnim = null; ta = 1; } }
  const ease = 1 - (1 - ta) ** 3;
  for (const raw of S.items) {
    if (furo && !(raw.type === 'image' && raw.locked)) abreFuro();
    if (erased?.has(raw.id) || oculto(raw)) continue;
    let it = previewItem(raw);
    if (!R.boxesTouch(R.bbox(it), vis)) continue;
    if (slides?.size) R.setDarkBackground(!slides.has(PG.pageOf(L, it)));
    if (editing?.id === it.id) {
      if (it.type === 'text') continue;
      it = { ...it, text: '' };
    }
    const parts = action?.type === 'erase' ? action.parts?.get(it.id) : null;
    if (parts) {
      for (const pc of parts) {
        let pi = pieceCache.get(pc);
        if (!pi) { pi = { ...it, pts: pc, arrow: it.arrow && endsAt(pc, it.pts) }; pieceCache.set(pc, pi); }
        R.drawStroke(ctx, pi, true);
      }
      continue;
    }
    const from = beautyAnim?.from.get(it.id);
    if (from && it.pts.length === from.length) {
      const q = new Array(from.length);
      for (let i = 0; i < q.length; i++) q[i] = from[i] + (it.pts[i] - from[i]) * ease;
      R.drawStroke(ctx, { ...it, pts: q });
    }
    else R.drawItem(ctx, it);
  }
  if (furo) abreFuro();
  R.setDarkBackground(darkBg);
  ctx.restore();
}

// ponteiro da caneta (coordenadas de tela). Contorno duplo (claro + escuro) para aparecer em qualquer fundo.
// ponta: caneta inclinada com a ponta exatamente no ponto da escrita · mira: cruz fina · ponto: só a tinta · anel: bolinha antiga
function drawPenCursor(x, y, c, kind) {
  const r = Math.max(2, c.width / 2);
  const outline = (w = 1.5) => {
    octx.lineWidth = w + 2; octx.strokeStyle = 'rgba(255,255,255,.9)'; octx.stroke();
    octx.lineWidth = w; octx.strokeStyle = 'rgba(0,0,0,.65)'; octx.stroke();
  };
  octx.save();
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // tamanho do ponteiro (P, M, G, GG): para a turma ver onde o professor escreve (retorno da aula de 04/11/2026)
  const k = escalaPonteiro();
  if (k !== 1) { octx.translate(x, y); octx.scale(k, k); octx.translate(-x, -y); }
  octx.lineJoin = 'round'; octx.lineCap = 'round';
  if (kind === 'ponta') {
    octx.translate(x, y); octx.rotate(Math.PI / 4);   // corpo para cima e à direita, como a caneta na mão
    octx.beginPath(); octx.moveTo(0, 0); octx.lineTo(-4.5, -11); octx.lineTo(4.5, -11); octx.closePath();
    octx.fillStyle = c.color; octx.fill(); outline(1.2);
    octx.beginPath(); octx.roundRect(-4.5, -32, 9, 21, 2);
    octx.fillStyle = '#ffffff'; octx.fill(); outline(1.2);
    octx.beginPath(); octx.rect(-4.5, -16, 9, 4); octx.fillStyle = c.color; octx.fill();
  } else if (kind === 'mira') {
    const g = Math.max(3, r + 2), L = g + 7;
    octx.beginPath();
    octx.moveTo(x - L, y); octx.lineTo(x - g, y); octx.moveTo(x + g, y); octx.lineTo(x + L, y);
    octx.moveTo(x, y - L); octx.lineTo(x, y - g); octx.moveTo(x, y + g); octx.lineTo(x, y + L);
    outline(1.2);
    octx.beginPath(); octx.arc(x, y, 1.6, 0, Math.PI * 2); octx.fillStyle = c.color; octx.fill();
  } else {
    if (kind === 'anel') { octx.beginPath(); octx.arc(x, y, r + 6, 0, Math.PI * 2); outline(1.5); }
    octx.beginPath(); octx.arc(x, y, r, 0, Math.PI * 2);
    octx.fillStyle = c.color; octx.fill();
    octx.lineWidth = 1; octx.strokeStyle = R.isDark(c.color) ? 'rgba(255,255,255,.8)' : 'rgba(0,0,0,.4)'; octx.stroke();
  }
  octx.restore();
}

function drawOverlay() {
  const v = S.view;
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, W, H);
  octx.setTransform(dpr * v.zoom, 0, 0, dpr * v.zoom, dpr * v.x, dpr * v.y);
  if (verEscondidos && !present) contornoDosEscondidos();
  if (ruler) drawRuler();
  drawInstruments();
  drawPlotAnim();
  if (action?.type === 'draw') {
    const s = action.stroke;
    if (action.holdShape) R.drawItem(octx, action.holdShape);   // caneta parada: já mostra a forma que vai ficar
    else R.drawStroke(octx, action.pred?.length ? { ...s, pts: s.pts.concat(action.pred) } : s);
  }
  if (action?.type === 'shape' && action.item) R.drawItem(octx, action.item);
  if (action?.type === 'lasso' && action.poly.length > 2) {
    octx.save();
    octx.setLineDash([6 / v.zoom, 5 / v.zoom]);
    octx.lineWidth = 1.5 / v.zoom;
    octx.strokeStyle = '#0f6cbd';
    octx.fillStyle = 'rgba(15,108,189,0.06)';
    octx.beginPath();
    const p = action.poly;
    octx.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length; i += 2) octx.lineTo(p[i], p[i + 1]);
    octx.closePath(); octx.fill(); octx.stroke();
    octx.restore();
  }
  // rastro do laser
  if (laser.length) {
    const now = performance.now(), L = lz(), dur = L.rastro, k = L.tam;
    laser = laser.filter(p => now - p.t < Math.max(dur, 130));
    octx.save();
    octx.lineCap = octx.lineJoin = 'round';
    if (dur > 0) for (let i = 1; i < laser.length; i++) {
      const a = laser[i - 1], b = laser[i];
      if (b.t - a.t > 200 || b.brk) continue;
      const age = Math.min(1, (now - b.t) / dur);
      octx.strokeStyle = rgba(L.cor, (1 - age) * 0.9);
      octx.lineWidth = (6 * (1 - age) + 2) * k / v.zoom;
      octx.beginPath(); octx.moveTo(a.x, a.y); octx.lineTo(b.x, b.y); octx.stroke();
    }
    const last = laser[laser.length - 1];
    if (last && now - last.t < 120) {
      const r = 7 * k / v.zoom;
      octx.shadowColor = L.cor; octx.shadowBlur = 16 * k;
      octx.fillStyle = L.cor; octx.strokeStyle = L.cor; octx.lineWidth = 2.5 * k / v.zoom;
      if (L.forma === 'anel') { octx.beginPath(); octx.arc(last.x, last.y, r * 1.6, 0, Math.PI * 2); octx.stroke(); octx.beginPath(); octx.arc(last.x, last.y, r * 0.35, 0, Math.PI * 2); octx.fill(); }
      else if (L.forma === 'mira') { const d = r * 2.2; octx.beginPath(); octx.moveTo(last.x - d, last.y); octx.lineTo(last.x - r * .6, last.y); octx.moveTo(last.x + r * .6, last.y); octx.lineTo(last.x + d, last.y); octx.moveTo(last.x, last.y - d); octx.lineTo(last.x, last.y - r * .6); octx.moveTo(last.x, last.y + r * .6); octx.lineTo(last.x, last.y + d); octx.stroke(); }
      else if (L.forma === 'seta') { const s = r * 3; octx.beginPath(); octx.moveTo(last.x, last.y); octx.lineTo(last.x + s * .35, last.y + s); octx.lineTo(last.x + s * .5, last.y + s * .55); octx.lineTo(last.x + s, last.y + s * .45); octx.closePath(); octx.fill(); }
      else { octx.beginPath(); octx.arc(last.x, last.y, r, 0, Math.PI * 2); octx.fill(); }
    }
    octx.restore();
  }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (action?.type === 'marquee') {
    const a = toScreen(action.x0, action.y0), b = toScreen(action.x1, action.y1);
    octx.save();
    octx.setLineDash([5, 4]); octx.strokeStyle = '#0f6cbd'; octx.fillStyle = 'rgba(15,108,189,0.06)';
    octx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y); octx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    octx.restore();
  }
  desenharCadeados();
  drawSelection();
  if (hover?.pen && ov.className === 'c-none' && (!action || action.type === 'draw' && cfg.tablet.cursorDraw !== false)) {
    // ponteiro da caneta pairando (a mesa digitalizadora não mostra cursor próprio; em mesa sem tela o professor olha o monitor)
    drawPenCursor(hover.x, hover.y, cfg.tools[tool] || cfg.tools.pen0, cfg.tablet.cursor || 'ponta');
  }
  drawShades();
  drawZoomLens();
  if (isHl(tool) && cfg.hlPrevia && hover && !spaceDown && action?.type !== 'draw') {
    const c = cfg.tools.highlighter, w = c.width;
    octx.save();
    octx.fillStyle = rgba(c.color, 0.35); octx.strokeStyle = 'rgba(0,0,0,.45)'; octx.lineWidth = 1; octx.setLineDash([4, 3]);
    octx.beginPath(); octx.roundRect(hover.x - w / 2, hover.y - w / 2, w, w, w * 0.15); octx.fill(); octx.stroke();
    octx.restore();
  }
  if ((tool === 'eraser' || action?.type === 'erase') && hover && !spaceDown) {
    octx.save();
    octx.strokeStyle = '#605e5c'; octx.fillStyle = 'rgba(255,255,255,0.6)'; octx.lineWidth = 1.5;
    octx.beginPath(); octx.arc(hover.x, hover.y, eraserR(), 0, Math.PI * 2); octx.fill(); octx.stroke();
    octx.restore();
  }
}

// F5 (26/11/2026): cadeado. Item com `travado` não se move, não muda de tamanho nem gira, e não sai pela borracha,
// pelo laço, pelo Delete nem pelo recortar; continua dando para escrever por cima e para selecioná-lo com um toque
// (para destravar). É outro campo que o `locked` das páginas importadas, que nem se seleciona
const travado = it => !!it?.travado;
const selTravada = () => [...sel].some(id => travado(byId(id)));
let avisoTravado = { msg: '', em: 0 };
function avisarTravado(n = 0) {
  const msg = n ? `${n === 1 ? '1 item travado ficou' : n + ' itens travados ficaram'}: toque no cadeado da barra para destravar` :
    'Item travado: toque no cadeado da barra da seleção para destravar';
  if (msg === avisoTravado.msg && performance.now() - avisoTravado.em < 2500) return;   // a mesma, repetida em seguida
  avisoTravado = { msg, em: performance.now() };
  toast(msg, 'comum');
}
// apagar ou recortar a seleção: os travados ficam
function tirarSelecao() {
  const ficam = [...sel].filter(id => travado(byId(id)));
  commit(S.items.filter(i => !sel.has(i.id) || travado(i)));
  sel = new Set(ficam);
  if (ficam.length) avisarTravado(ficam.length);
}
function alternarCadeado() {
  const ids = new Set(sel), travar = ![...ids].every(id => travado(byId(id)));
  commit(S.items.map(i => !ids.has(i.id) ? i : travar ? { ...i, travado: true } : (({ travado: _, ...r }) => r)(i)));
  toast(travar ? (ids.size === 1 ? 'Travado no lugar: não move, não muda de tamanho e não é apagado por acidente' : `${ids.size} itens travados no lugar`)
    : (ids.size === 1 ? 'Destravado' : `${ids.size} itens destravados`), 'comum');
}
// o cadeado pequeno no canto de cada item travado (fora da apresentação)
function desenharCadeados() {
  if (present) return;
  const z = S.view.zoom;
  octx.save();
  for (const it of S.items) {
    if (!it.travado || oculto(it)) continue;
    const b = R.bbox(it), a = toScreen(b.x + b.w, b.y);
    if (a.x < -20 || a.y < -20 || a.x > W + 20 || a.y > H + 20 || b.w * z < 4) continue;
    const x = a.x - 6, y = a.y + 2;
    octx.fillStyle = 'rgba(255,255,255,.92)'; octx.strokeStyle = 'rgba(66,66,66,.85)'; octx.lineWidth = 1.2;
    octx.beginPath(); octx.arc(x, y + 6, 9, 0, Math.PI * 2); octx.fill();
    octx.beginPath(); octx.rect(x - 4, y + 4.5, 8, 6); octx.stroke();
    octx.beginPath(); octx.arc(x, y + 4.5, 2.8, Math.PI, 0); octx.stroke();
  }
  octx.restore();
}

// caixa da seleção em coordenadas de tela
function selBox() {
  if (!sel.size) return null;
  const items = S.items.filter(i => sel.has(i.id)).map(previewItem);
  const b = R.unionBox(items);
  if (!b) return null;
  const a = toScreen(b.x, b.y);
  const pad = 8;
  return { x: a.x - pad, y: a.y - pad, w: b.w * S.view.zoom + pad * 2, h: b.h * S.view.zoom + pad * 2 };
}

function drawSelection() {
  const bar = $('selbar');
  const b = selBox();
  if (!b || editing) { bar.hidden = true; return; }
  octx.save();
  octx.strokeStyle = 'rgba(255,255,255,.9)'; octx.lineWidth = 3.5;
  octx.strokeRect(b.x, b.y, b.w, b.h);
  const travada = selTravada();
  octx.strokeStyle = travada ? '#6e6e6e' : '#0f6cbd'; octx.lineWidth = 1.5; octx.setLineDash([6, 4]);
  octx.strokeRect(b.x, b.y, b.w, b.h);
  octx.setLineDash([]);
  octx.fillStyle = '#fff';
  if (travada) { octx.restore(); }   // F5: travado não tem alça de tamanho nem de girar
  else {
  octx.beginPath(); octx.arc(b.x + b.w, b.y + b.h, 11, 0, Math.PI * 2); octx.fill(); octx.stroke();
  // alça de girar
  octx.beginPath(); octx.moveTo(b.x + b.w / 2, b.y); octx.lineTo(b.x + b.w / 2, b.y - 22); octx.stroke();
  octx.beginPath(); octx.arc(b.x + b.w / 2, b.y - 30, 8, 0, Math.PI * 2); octx.fill(); octx.stroke();
  octx.fillStyle = '#0f6cbd'; octx.font = '12px "Segoe UI"'; octx.textAlign = 'center'; octx.textBaseline = 'middle';
  octx.fillText('⟳', b.x + b.w / 2, b.y - 30);
  if (action?.type === 'rotate') octx.fillText(`${Math.round(action.ang * 180 / Math.PI)}°`, b.x + b.w / 2, b.y - 52);
  octx.restore();
  }
  if (action?.type === 'transform') { bar.hidden = true; return; }
  { const t = bar.querySelector('[data-sel="travar"]'), todos = [...sel].every(id => travado(byId(id)));
    t.classList.toggle('on', todos); t.setAttribute('aria-pressed', todos ? 'true' : 'false');
    t.title = todos ? 'Destravar: volta a mover, mudar de tamanho e apagar' : 'Cadeado: travar no lugar (não move, não muda de tamanho e não é apagado por acidente; dá para escrever por cima)'; }
  const single = sel.size === 1 ? byId([...sel][0]) : null;
  bar.querySelector('[data-sel="edit"]').hidden = !(single && (single.type === 'text' || single.type === 'note'));
  bar.querySelector('[data-sel="numero"]').hidden = ![...sel].some(id => CB.ehCarimbo(byId(id)));
  bar.querySelector('[data-sel="color"]').hidden = [...sel].every(id => { const it = byId(id); return it?.type === 'image' && !it.lib; });
  const leg = bar.querySelector('[data-sel="legendas"]'), comTexto = [...sel].map(byId).filter(libComTexto);
  leg.hidden = !comTexto.length;
  const ligadas = comTexto.every(i => !i.semLegendas);
  leg.classList.toggle('on', ligadas); leg.setAttribute('aria-pressed', String(ligadas));
  leg.title = ligadas ? 'Legendas ligadas: toque para esconder os textos da forma' : 'Legendas escondidas: toque para mostrar os textos da forma';
  bar.querySelector('[data-sel="beautify"]').hidden = ![...sel].some(id => { const it = byId(id); return it && canBeautify(it); });
  bar.querySelector('[data-sel="original"]').hidden = ![...sel].some(id => byId(id)?.orig || byId(id)?.ink);
  bar.querySelector('[data-sel="ocr"]').hidden = serverInfo().ocr === false || ![...sel].some(id => byId(id)?.type === 'stroke' && byId(id)?.tool === 'pen');
  bar.querySelector('[data-sel="font"]').hidden = ![...sel].some(id => ['text', 'note'].includes(byId(id)?.type));
  bar.querySelectorAll('[data-sel="menor"], [data-sel="maior"]').forEach(b => { b.hidden = bar.querySelector('[data-sel="font"]').hidden; });
  const grps = new Set([...sel].map(id => byId(id)?.grp || ''));
  bar.querySelector('[data-sel="group"]').hidden = sel.size < 2 || (grps.size === 1 && !grps.has(''));
  bar.querySelector('[data-sel="ungroup"]').hidden = ![...grps].some(Boolean);
  bar.hidden = false;
  const bw = bar.offsetWidth, bh = bar.offsetHeight;
  let x = b.x + b.w / 2 - bw / 2, y = b.y - bh - 46;   // acima da alça de girar
  if (y < 70) y = b.y + b.h + 14;
  if (y + bh > H - 8) y = Math.max(70, b.y + 8);
  bar.style.left = Math.max(8, Math.min(W - bw - 8, x)) + 'px';
  bar.style.top = y + 'px';
}

// ================= régua =================
function rulerDims() { return { len: RULER_LEN / S.view.zoom, th: RULER_TH / S.view.zoom }; }
function rulerLocal(x, y) {
  const a = ruler.angle * Math.PI / 180, dx = x - ruler.x, dy = y - ruler.y;
  return { u: dx * Math.cos(a) + dy * Math.sin(a), v: -dx * Math.sin(a) + dy * Math.cos(a) };
}
function rulerWorld(u, v) {
  const a = ruler.angle * Math.PI / 180;
  return { x: ruler.x + u * Math.cos(a) - v * Math.sin(a), y: ruler.y + u * Math.sin(a) + v * Math.cos(a) };
}
function onRuler(x, y) {
  if (!ruler) return false;
  const { len, th } = rulerDims(), l = rulerLocal(x, y);
  return Math.abs(l.u) <= len / 2 && Math.abs(l.v) <= th / 2;
}
function toggleRuler() {
  if (ruler) ruler = null;
  else { const c = toWorld(W / 2, H / 2); ruler = { x: c.x, y: c.y, angle: 0 }; }
  syncToolbar();
  requestRender(false);
}
function drawRuler() {
  const z = S.view.zoom, { len, th } = rulerDims();
  octx.save();
  octx.translate(ruler.x, ruler.y);
  octx.rotate(ruler.angle * Math.PI / 180);
  octx.shadowColor = 'rgba(0,0,0,0.25)'; octx.shadowBlur = 12; octx.shadowOffsetY = 2;
  octx.fillStyle = 'rgba(250,250,250,0.88)';
  octx.beginPath(); octx.roundRect(-len / 2, -th / 2, len, th, 6 / z); octx.fill();
  octx.shadowColor = 'transparent';
  octx.strokeStyle = '#8a8886'; octx.lineWidth = 1 / z; octx.stroke();
  octx.strokeStyle = '#424242';
  octx.beginPath();
  const step = 10 / z;
  let k = 0;
  for (let u = -len / 2 + step; u < len / 2; u += step, k++) {
    const tl = ((k + 1) % 10 === 0 ? 22 : (k + 1) % 5 === 0 ? 14 : 8) / z;
    octx.moveTo(u, -th / 2); octx.lineTo(u, -th / 2 + tl);
    octx.moveTo(u, th / 2); octx.lineTo(u, th / 2 - tl);
  }
  octx.stroke();
  let ang = ((-ruler.angle % 360) + 360) % 360;
  if (ang > 180) ang -= 180;
  octx.fillStyle = '#242424';
  octx.font = `600 ${18 / z}px "Segoe UI", sans-serif`;
  octx.textAlign = 'center'; octx.textBaseline = 'middle';
  octx.fillText(`${Math.round(ang)}°`, 0, 0);
  octx.restore();
}

// ================= barra de ferramentas =================
function syncToolbar() {
  syncRevelar();
  syncFitas();
  document.querySelectorAll('#inkbar [data-tool]').forEach(b => {
    const t = b.dataset.tool;
    b.classList.toggle('active', t === tool);
    if (b.classList.contains('pen')) {
      const c = cfg.tools[t];
      b.innerHTML = penIcon(isHl(t) ? c.color : inkShown(c.color), isHl(t) ? 'highlighter' : 'pen');
      b.title = t === 'highlighter' ? 'Marca-texto (H): toque de novo para cor e espessura'
        : isHl(t) ? `Marca-texto ${t.slice(2)}: toque de novo para cor e espessura`
        : `Caneta ${+t.slice(3) + 1}${+t.slice(3) < 9 ? ` (tecla ${+t.slice(3) + 1})` : ''}: toque de novo para cor e espessura`;
    }
  });
  $('tRuler').classList.toggle('on', !!ruler);
  $('tInkShape').classList.toggle('on', cfg.inkShape);
  document.querySelector('#selbar [data-sel="encaixe"]')?.classList.toggle('on', !!(cfg.encaixe?.grade || cfg.encaixe?.giro));
  $('tBeautify').classList.toggle('on', !!cfg.tablet.beautify);
  $('tRascunho').classList.toggle('on', noRascunho || !!cfg.rascBar);
  syncRascBar();
  $('tRascunho').classList.toggle('rasc-oculto', !!S?.board.rascunhoOculto);
  $('board').classList.toggle('no-rascunho', noRascunho);
  document.querySelectorAll('#createbar [data-create]').forEach(b =>
    b.classList.toggle('on', (b.dataset.create === 'text' && tool === 'text') || (b.dataset.create === 'draw' && mostraDrawBar()) || (b.dataset.create === 'cena' && !!cena)));
  document.querySelectorAll('#drawbar [data-k]').forEach(b => b.classList.toggle('active', tool === 'shape' && b.dataset.k === shapeKind));
  document.querySelector('#drawbar [data-fill]')?.classList.toggle('on', !!cfg.shapeFill);
  setCursor();
  syncPresentBar();
  syncTeachBar();
}

function setTool(t) {
  if (t !== 'compass') compassSt = null;
  if (t !== tool && (isPen(t) || isHl(t) || t === 'eraser' || t === 'laser')) clearSel();
  tool = t;
  saveCfg();
  syncToolbar();
  requestRender(false);
}

function setCursor(state) {
  if (!ov) return;
  let c = 'c-' + (state || ({ select: 'select', lasso: 'select', text: 'text', eraser: 'eraser', hand: 'pan' }[tool] || 'draw'));
  if (spaceDown && !state) c = 'c-pan';
  ov.className = c;
}

// botões de caneta e marca-texto na barra: 4 + 1 de fábrica; o professor pode adicionar até 8 canetas e 3 marca-textos
function montaCanetas() {
  const bar = $('inkbar');
  bar.querySelectorAll('.pen, .pen-add, .estojo-btn').forEach(b => b.remove());
  const np = Math.max(4, Math.min(MAX_PENS, cfg.nPens || 4)), nh = Math.max(1, Math.min(MAX_HLS, cfg.nHls || 1));
  const ts = [...Array(np).keys()].map(i => 'pen' + i).concat(['highlighter'], [...Array(nh - 1).keys()].map(i => 'hl' + (i + 2)));
  const ref = bar.querySelector('.sep');
  for (const tt of ts) {
    const b = Object.assign(document.createElement('button'), { className: 'pen' });
    b.dataset.tool = tt;
    b.addEventListener('click', () => toolClick(b));
    bar.insertBefore(b, ref);
  }
  const add = Object.assign(document.createElement('button'), { className: 'ib pen-add', title: 'Adicionar ou tirar canetas e marca-textos da barra', innerHTML: ICON.plus });
  add.onclick = () => canetasPop(add);
  bar.insertBefore(add, ref);
  // o estojo tem botão próprio, com nome, em vez de ficar escondido no "+"
  const est = Object.assign(document.createElement('button'), { className: 'ib estojo-btn',
    title: 'Estojos: trocar todas as canetas de uma vez (quadro branco, giz, projetor, lápis…)', innerHTML: ICON.estojo + '<small>Estojo</small>' });
  est.onclick = () => estojoPop(est);
  bar.insertBefore(est, ref);
  if (!ts.includes(tool) && (isPen(tool) || isHl(tool))) tool = 'pen0';
}
function canetasPop(anchor) {
  const np = cfg.nPens || 4, nh = cfg.nHls || 1;
  showPop(anchor, `<h4>Canetas na barra</h4>
    <div class="row"><span style="flex:1">Canetas: <b>${np}</b> (até ${MAX_PENS})</span><button class="btn" data-a="p-" ${np <= 4 ? 'disabled' : ''}>−</button><button class="btn" data-a="p+" ${np >= MAX_PENS ? 'disabled' : ''}>+</button></div>
    <div class="row"><span style="flex:1">Marca-textos: <b>${nh}</b> (até ${MAX_HLS})</span><button class="btn" data-a="h-" ${nh <= 1 ? 'disabled' : ''}>−</button><button class="btn" data-a="h+" ${nh >= MAX_HLS ? 'disabled' : ''}>+</button></div>
    <small style="color:#666">Cada uma guarda a própria cor e espessura. Tirar da barra não apaga o que já foi escrito.</small>
    <div class="row" style="justify-content:flex-end;margin-top:6px"><button class="btn" data-a="estojos" title="Trocar todas as canetas de uma vez">${ICON.estojo} Estojos…</button></div>`, p => {
    const muda = (k, d) => { cfg[k] = (cfg[k] || (k === 'nPens' ? 4 : 1)) + d; saveCfg(); montaCanetas(); syncToolbar(); hidePop(); canetasPop(anchor); };
    p.querySelector('[data-a="p-"]').onclick = () => muda('nPens', -1);
    p.querySelector('[data-a="p+"]').onclick = () => muda('nPens', 1);
    p.querySelector('[data-a="h-"]').onclick = () => muda('nHls', -1);
    p.querySelector('[data-a="h+"]').onclick = () => muda('nHls', 1);
    p.querySelector('[data-a="estojos"]').onclick = () => { hidePop(); estojoPop(document.querySelector('#inkbar .estojo-btn') || anchor); };
  });
}

// menu de estojos em cartões, cada um com a prévia das canetas no fundo do próprio estojo
function estojoPrevia(cv, e) {
  const W = 200, H = 60, g = cv.getContext('2d'), fundo = e.fundo || '#ffffff';
  cv.width = W * 2; cv.height = H * 2; g.setTransform(2, 0, 0, 2, 0, 0);
  R.drawBackground(g, { color: fundo, textura: e.textura, pattern: e.folha || 'none', origin: { x: -60, y: -12 } }, { x: 0, y: 0, zoom: 0.6 }, W, H);
  const n = Math.max(1, e.nPens || 4), passo = (W - 16) / n;
  R.withDarkBackground(R.isDark(fundo), () => {
    for (let i = 0; i < n; i++) {
      const t = e.tools['pen' + i] || DEFAULT_TOOLS['pen' + i], x0 = 8 + i * passo + 3, ww = passo - 6, pts = [];
      for (let j = 0; j <= 18; j++) { const u = j / 18; pts.push(x0 + u * ww, H * 0.44 - Math.sin(u * Math.PI * 2) * H * 0.2, 0.4 + 0.5 * Math.sin(u * Math.PI)); }
      const s = { type: 'stroke', tool: 'pen', color: t.color, width: Math.min(5, Math.max(1.5, t.width * 0.7)), pts, pr: true, taper: true };
      if (t.style && t.style !== 'normal') { s.style = t.style; s.nib = t.nib ?? (t.style === 'marker' ? 30 : 45); }
      R.drawStroke(g, s);
    }
  });
  const hlt = e.tools.highlighter || DEFAULT_TOOLS.highlighter;
  g.globalAlpha = 0.45; g.fillStyle = hlt.color; g.fillRect(10, H - 11, W - 20, 6); g.globalAlpha = 1;
}
function estojoPop(anchor) {
  const fab = new Set(ESTOJOS_FABRICA.map(e => e.id));
  showPop(anchor, `<h4>Estojos de canetas</h4>
    <small style="color:#666">Um toque troca as cores, as espessuras e os estilos de todas as canetas.</small>
    <div class="est-grade">${estojos().map(e => `<div class="est-card${cfg.estojoAtual === e.id ? ' on' : ''}" data-u="${esc(e.id)}" role="button" tabindex="0" title="Usar o estojo ${esc(e.nome)}">
      <canvas></canvas><div class="est-nome">${esc(e.nome)}</div>
      <div class="est-tags">${cfg.estojoAtual === e.id ? '<span class="em-uso">Em uso</span>' : ''}${e.fundo ? '<span>Muda o fundo</span>' : ''}${e.folha ? '<span>Com folha</span>' : ''}${fab.has(e.id) ? '' : '<span>Meu</span>'}</div>
      ${fab.has(e.id) ? '' : `<button class="ib est-del" data-del="${esc(e.id)}" title="Excluir este estojo">${ICON.trash}</button>`}</div>`).join('')}</div>
    <label class="row"><input type="checkbox" id="estFundo" ${cfg.estojoFundo !== false ? 'checked' : ''}> Trocar também o fundo e a folha do quadro, quando o estojo tiver</label>
    <h4>Guardar as canetas atuais</h4>
    <div class="row"><input id="estNome" placeholder="Nome do estojo (ex.: Hidráulica)" maxlength="40" style="flex:1"><button class="btn" data-a="salvar" title="Guarda as cores, espessuras e estilos atuais das canetas com esse nome">Salvar</button></div>
    <label class="row"><input type="checkbox" id="estComFundo"> Guardar junto a cor e a textura do fundo atual</label>`, p => {
    p.classList.add('est-pop');
    const lista = estojos();
    p.querySelectorAll('.est-card').forEach(card => {
      const e = lista.find(x => x.id === card.dataset.u);
      estojoPrevia(card.querySelector('canvas'), e);
      const usa = () => { hidePop(); usarEstojo(e, cfg.estojoFundo !== false); };
      card.onclick = usa;
      card.onkeydown = ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); usa(); } };
    });
    p.querySelectorAll('[data-del]').forEach(x => x.onclick = ev => {
      ev.stopPropagation();
      cfg.estojos = (cfg.estojos || []).filter(e => e.id !== x.dataset.del); saveCfg(); hidePop(); estojoPop(anchor);
    });
    p.querySelector('#estFundo').onchange = ev => { cfg.estojoFundo = ev.target.checked; saveCfg(); };
    const nome = p.querySelector('#estNome');
    nome.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') p.querySelector('[data-a="salvar"]').click(); });
    p.querySelector('[data-a="salvar"]').onclick = () => {
      const n = nome.value.trim();
      if (!n) { nome.focus(); return toast('Dê um nome ao estojo'); }
      const e = { id: 'e' + Date.now().toString(36), nome: n, ...canetasAtuais() };
      if (p.querySelector('#estComFundo').checked) { e.fundo = S.board.background.color; if (S.board.background.textura) e.textura = S.board.background.textura; }
      cfg.estojos = [...(cfg.estojos || []), e]; cfg.estojoAtual = e.id; saveCfg();
      hidePop(); estojoPop(anchor); toast(`Estojo "${n}" salvo`);
    };
  });
}

function toolClick(b) {
  const t = b.dataset.tool;
  if (t === tool && (isPen(t) || isHl(t))) return penPop(b, t);
  if (t === tool && t === 'eraser') return eraserPop(b);
  if (t === tool && t === 'laser') return laserPop(b);
  hidePop();
  setTool(t);
}

// opções do ponteiro (desenho em editor.drawPenCursor); ícones pequenos para o menu da caneta
const CURSORS = [
  ['ponta', 'Ponta de caneta', '<svg viewBox="0 0 24 24" width="22" height="22"><g transform="rotate(45 6 18)" fill="#fff" stroke="#333" stroke-width="1.2" stroke-linejoin="round"><path d="M6 18l-2.5-6h5z" fill="#333"/><rect x="3.5" y="0" width="5" height="12" rx="1"/></g></svg>'],
  ['mira', 'Mira', '<svg viewBox="0 0 24 24" width="22" height="22" stroke="#333" stroke-width="1.5" stroke-linecap="round"><path d="M12 3v6M12 15v6M3 12h6M15 12h6"/><circle cx="12" cy="12" r="1.3" fill="#333"/></svg>'],
  ['ponto', 'Ponto', '<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="3" fill="#333"/></svg>'],
  ['anel', 'Bolinha', '<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="8" fill="none" stroke="#333" stroke-width="1.5"/><circle cx="12" cy="12" r="2.5" fill="#333"/></svg>'],
];

const TAM_PONTEIRO = [['p', 'P', 1], ['m', 'M', 1.5], ['g', 'G', 2], ['gg', 'GG', 3]];
function escalaPonteiro() { return (TAM_PONTEIRO.find(([k]) => k === cfg.tablet.cursorTam) || TAM_PONTEIRO[0])[2]; }

function penPop(anchor, t) {
  const c = cfg.tools[t], hl = isHl(t);
  const pal = hl ? HL_PALETTE : PALETTE, widths = hl ? HL_WIDTHS : PEN_WIDTHS;
  const recent = (cfg.recent || []).filter(x => !pal.includes(x)).slice(0, 8);
  const styles = [['normal', 'Normal'], ['fountain', 'Tinteiro'], ['calligraphy', 'Caligrafia'], ['brush', 'Pincel'], ['giz', 'Giz'],
    ['pencil', 'Lápis'], ['marker', 'Marcador'], ['watercolor', 'Aquarela']];
  const st = c.style || 'normal';
  showPop(anchor, `
    <canvas class="pen-prev" width="300" height="64"></canvas>
    <h4>Cor</h4><div class="swatches">${pal.map(x => `<button class="sw${x === c.color ? ' on' : ''}" data-c="${x}" style="background:${x}" title="${corNome(x)}" aria-label="${corNome(x)}"></button>`).join('')}</div>
    <div class="swatches" style="margin-top:6px">${recent.map(x => `<button class="sw${x === c.color ? ' on' : ''}" data-c="${x}" style="background:${x}" title="Usada há pouco: ${corNome(x)}" aria-label="${corNome(x)}"></button>`).join('')}
      <label class="sw custom" title="Outra cor…"><input type="color" id="pCustom" value="${c.color}">+</label></div>
    <h4>Espessura</h4><div class="widths">${widths.map(w => `<button class="wd${w === c.width ? ' on' : ''}" data-w="${w}" title="${w}"><i style="width:${Math.min(26, w * (hl ? .6 : 1.6) + 3)}px;height:${Math.min(26, w * (hl ? .6 : 1.6) + 3)}px;background:${c.color === '#ffffff' ? '#ccc' : c.color}"></i></button>`).join('')}</div>
    ${hl ? `<h4>Intensidade</h4><div class="seg intens">${INTENSIDADES.map(([v, n]) => `<button data-op="${v}" class="${v === opacidade(c.op) ? 'on' : ''}">${n}</button>`).join('')}</div>
      <small class="tb-nota">Segure Shift enquanto marca para um traço reto.</small>
      <label class="row"><input type="checkbox" id="pHlPrev" ${cfg.hlPrevia ? 'checked' : ''}> Mostrar a área que será marcada antes de pintar</label>` : ''}
    ${hl ? '' : `<h4>Estilo</h4><div class="seg estilos">${styles.map(([k, n]) => `<button data-s="${k}" class="${k === st ? 'on' : ''}">${n}</button>`).join('')}</div>
      ${st === 'calligraphy' || st === 'marker' ? `<div class="row"><small>${st === 'marker' ? 'Ângulo da ponta' : 'Ângulo da pena'}</small><input type="range" id="pNib" min="0" max="90" value="${c.nib ?? (st === 'marker' ? 30 : 45)}"><small id="pNibV">${c.nib ?? (st === 'marker' ? 30 : 45)}°</small></div>` : ''}
      <label class="row"><input type="checkbox" id="pArrow" ${c.arrow ? 'checked' : ''}> Ponta de seta no fim do traço</label>`}
    <h4>Ponteiro da caneta na tela</h4><div class="seg cursors">${CURSORS.map(([k, n, svg]) => `<button data-k="${k}" class="${k === (cfg.tablet.cursor || 'ponta') ? 'on' : ''}" title="${n}">${svg}<small>${n}</small></button>`).join('')}</div>
    <h4>Tamanho do ponteiro</h4><div class="seg tamPont">${TAM_PONTEIRO.map(([k, n, e]) => `<button data-tp="${k}" class="${k === (cfg.tablet.cursorTam || 'p') ? 'on' : ''}" title="Ponteiro ${n} (${String(e).replace('.', ',')}x): maior ajuda a turma a ver onde você escreve">${(CURSORS.find(c => c[0] === (cfg.tablet.cursor || 'ponta')) || CURSORS[0])[2].replace(/width="22" height="22"/, `width="${Math.round(14 * e)}" height="${Math.round(14 * e)}"`)}<small>${n}</small></button>`).join('')}</div>
    <label class="row"><input type="checkbox" id="pCurDraw" ${cfg.tablet.cursorDraw !== false ? 'checked' : ''}> Manter o ponteiro visível enquanto escreve</label>
    <label class="row"><input type="checkbox" id="pCurMouse" ${cfg.tablet.mouseCursor !== false ? 'checked' : ''}> Usar este ponteiro também com o mouse</label>
    <label class="row"><input type="checkbox" id="pColarCentro" ${cfg.colarCentro ? 'checked' : ''}> Ctrl+V cola no centro da tela (e não onde a caneta tocou por último)</label>
    <div class="row" style="justify-content:flex-end;margin-top:6px"><button class="btn" id="pReset" title="Volta a cor, a espessura e o estilo de fábrica desta caneta, e o ponteiro da tela">Restaurar padrão</button></div>`,
    p => {
      const reopen = () => { saveCfg(); syncToolbar(); hidePop(); penPop(anchor, t); };
      const setColor = col => { c.color = col; cfg.recent = [col, ...(cfg.recent || []).filter(x => x !== col)].slice(0, 12); reopen(); };
      p.querySelectorAll('[data-c]').forEach(x => x.onclick = () => setColor(x.dataset.c));
      p.querySelector('#pCustom').onchange = e => setColor(e.target.value);
      p.querySelectorAll('[data-w]').forEach(x => x.onclick = () => { c.width = +x.dataset.w; saveCfg(); p.querySelectorAll('[data-w]').forEach(y => y.classList.toggle('on', y === x)); drawPrev(); });
      p.querySelectorAll('[data-s]').forEach(x => x.onclick = () => { c.style = x.dataset.s; reopen(); });
      p.querySelectorAll('[data-op]').forEach(x => x.onclick = () => { c.op = +x.dataset.op; saveCfg(); p.querySelectorAll('[data-op]').forEach(y => y.classList.toggle('on', y === x)); drawPrev(); });
      const nibEl = p.querySelector('#pNib');
      if (nibEl) nibEl.oninput = () => { c.nib = +nibEl.value; p.querySelector('#pNibV').textContent = c.nib + '°'; saveCfg(); drawPrev(); };
      p.querySelectorAll('[data-k]').forEach(x => x.onclick = () => { cfg.tablet.cursor = x.dataset.k; reopen(); });   // a prévia dos tamanhos troca de desenho
      p.querySelectorAll('[data-tp]').forEach(x => x.onclick = () => { cfg.tablet.cursorTam = x.dataset.tp; saveCfg(); p.querySelectorAll('[data-tp]').forEach(y => y.classList.toggle('on', y === x)); });
      p.querySelector('#pCurDraw').onchange = e => { cfg.tablet.cursorDraw = e.target.checked; saveCfg(); };
      p.querySelector('#pCurMouse').onchange = e => { cfg.tablet.mouseCursor = e.target.checked; saveCfg(); };
      p.querySelector('#pColarCentro').onchange = e => { cfg.colarCentro = e.target.checked; saveCfg(); };
      p.querySelector('#pReset').onclick = () => {
        cfg.tools[t] = structuredClone(DEFAULT_TOOLS[t]); cfg.tablet.cursor = 'ponta'; cfg.tablet.cursorDraw = true; delete cfg.tablet.cursorTam;
        saveCfg(); syncToolbar(); hidePop(); penPop(anchor, t); toast('Caneta de volta ao padrão');
      };
      p.querySelector('#pHlPrev')?.addEventListener('change', e => { cfg.hlPrevia = e.target.checked; saveCfg(); });
      const ar = p.querySelector('#pArrow');
      if (ar) ar.onchange = () => { c.arrow = ar.checked; saveCfg(); drawPrev(); };
      // pré-visualização do traço com a cor, espessura e estilo escolhidos
      const cv = p.querySelector('.pen-prev'), g = cv.getContext('2d');
      function drawPrev() {
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.fillStyle = R.isDark(S.board.background.color) ? S.board.background.color : '#ffffff';
        g.fillRect(0, 0, cv.width, cv.height);
        const pts = [];
        for (let i = 0; i <= 60; i++) { const u = i / 60; pts.push(14 + u * 272, 34 - Math.sin(u * Math.PI * 2) * 16, hl ? 0.5 : 0.25 + 0.6 * Math.sin(u * Math.PI)); }
        const s = { type: 'stroke', tool: hl ? 'highlighter' : 'pen', color: c.color, width: c.width, pts, pr: !hl, taper: !hl, arrow: !hl && c.arrow, op: hl ? c.op : undefined };
        if (!hl && st !== 'normal') { s.style = st; s.nib = c.nib ?? (st === 'marker' ? 30 : 45); }
        R.withDarkBackground(R.isDark(S.board.background.color), () => R.drawStroke(g, s));
      }
      drawPrev();
    });
}

function eraserPop(anchor) {
  const m = cfg.eraserMode || 'stroke', r = eraserR();
  showPop(anchor, `<h4>Borracha</h4><div class="seg"><button data-m="stroke" class="${m === 'stroke' ? 'on' : ''}">Traço inteiro</button><button data-m="partial" class="${m === 'partial' ? 'on' : ''}">Só onde passar</button></div>
    <h4>Tamanho</h4><div class="seg">${ERASER_SIZES.map(([n, v]) => `<button data-z="${v}" class="${v === r ? 'on' : ''}">${n}</button>`).join('')}</div>
    <div class="row"><input type="range" id="eSize" min="3" max="120" value="${r}" style="flex:1"><canvas id="eDot" width="64" height="64" style="width:32px;height:32px"></canvas></div>
    <div class="menu" style="padding:8px 0 0"><button data-a="all" class="danger">${ICON.trash} Limpar o quadro…</button></div>`, p => {
    p.querySelectorAll('[data-m]').forEach(x => x.onclick = () => { cfg.eraserMode = x.dataset.m; saveCfg(); p.querySelectorAll('[data-m]').forEach(y => y.classList.toggle('on', y === x)); });
    const sl = p.querySelector('#eSize'), dot = p.querySelector('#eDot').getContext('2d');
    const show = () => {
      const v = eraserR();
      dot.clearRect(0, 0, 64, 64); dot.beginPath(); dot.arc(32, 32, Math.min(30, v / 2 + 1), 0, Math.PI * 2);
      dot.fillStyle = '#e1dfdd'; dot.fill(); dot.strokeStyle = '#605e5c'; dot.lineWidth = 2; dot.stroke();
      p.querySelectorAll('[data-z]').forEach(y => y.classList.toggle('on', +y.dataset.z === v));
    };
    const set = v => { cfg.eraserSize = +v; saveCfg(); sl.value = v; show(); };
    sl.oninput = () => set(sl.value);
    p.querySelectorAll('[data-z]').forEach(x => x.onclick = () => set(x.dataset.z));
    show();
    p.querySelector('[data-a="all"]').onclick = () => { hidePop(); clearBoard(); };
  });
}

// caneta parada no fim do traço por um instante: o traço vira forma (mexeu de novo, volta a ser traço)
function vigiaParada(a, x, y) {
  if (a.hx != null && Math.hypot(x - a.hx, y - a.hy) < 6) return;   // tremor da mão não conta como movimento
  a.hx = x; a.hy = y; a.holdShape = null; clearTimeout(a.holdTimer);
  a.holdTimer = setTimeout(() => {
    if (action !== a) return;
    a.holdShape = R.recognizeShape(a.stroke, cfg.formaOpc);
    if (a.holdShape) requestRender(false);
  }, 600);
}

// tinta vira forma: liga/desliga e escolhe o que reconhecer
function inkShapePop(anchor) {
  const O = { ...R.FORMA_OPC, ...(cfg.formaOpc || {}) };
  const OP = [['linha', 'Retas'], ['elipse', 'Círculos e elipses'], ['retangulo', 'Retângulos'], ['poligono', 'Triângulos e polígonos'],
    ['angulos', 'Prender retas em 0°, 45° e 90°'], ['circulo', 'Quase redondo vira círculo perfeito'], ['quadrado', 'Quase quadrado vira quadrado perfeito']];
  showPop(anchor, `<h4>Tinta vira forma</h4>
    <div class="seg"><button data-on="1" class="${cfg.inkShape ? 'on' : ''}">Ligado</button><button data-on="0" class="${cfg.inkShape ? '' : 'on'}">Desligado (desenho livre)</button></div>
    <h4>Quando</h4>
    <div class="seg"><button data-m="soltar" class="${cfg.inkShapeModo !== 'segurar' ? 'on' : ''}">Ao soltar a caneta</button><button data-m="segurar" class="${cfg.inkShapeModo === 'segurar' ? 'on' : ''}" title="Desenhe e deixe a caneta parada no fim por meio segundo; o resto continua desenho livre">Ao segurar a caneta parada no fim</button></div>
    <h4>Reconhecer</h4>${OP.slice(0, 4).map(([k, n]) => `<label class="row"><input type="checkbox" data-o="${k}" ${O[k] ? 'checked' : ''}> ${n}</label>`).join('')}
    <h4>Ajustes</h4>${OP.slice(4).map(([k, n]) => `<label class="row"><input type="checkbox" data-o="${k}" ${O[k] ? 'checked' : ''}> ${n}</label>`).join('')}
    <small style="color:#666">Vale para as canetas; desenhe a forma num traço só e solte.</small>`, p => {
    p.querySelectorAll('[data-on]').forEach(x => x.onclick = () => { cfg.inkShape = x.dataset.on === '1'; saveCfg(); syncToolbar(); hidePop(); inkShapePop(anchor); });
    p.querySelectorAll('[data-m]').forEach(x => x.onclick = () => { cfg.inkShapeModo = x.dataset.m; cfg.inkShape = true; saveCfg(); syncToolbar(); hidePop(); inkShapePop(anchor); });
    p.querySelectorAll('[data-o]').forEach(x => x.onchange = () => { cfg.formaOpc = { ...O, ...(cfg.formaOpc || {}), [x.dataset.o]: x.checked }; saveCfg(); });
  });
}

// barra própria do rascunho: quatro botões grandes e a contagem, em vez de um menu
function montaRascBar() {
  const bar = $('rascbar');
  if (!bar) return;
  bar.hidden = !cfg.rascBar || !S;
  if (!bar.querySelector('[data-r]')) {
    const min = bar.querySelector('.bar-min');
    bar.innerHTML = `<span class="rb-tit">Rascunho <small id="rbN"></small></span>
      <button class="cb" data-r="escrever" title="Ligado: o que for escrito vai para o rascunho (moldura laranja)">${ICON.pen}<small>Escrever</small></button>
      <button class="cb" data-r="imagem" title="Põe uma imagem no rascunho (some junto quando o rascunho é ocultado)">${ICON.image}<small>Imagem</small></button>
      <button class="cb" data-r="ver" title="Esconder ou mostrar todo o rascunho">${ICON.layers}<small id="rbVer">Ocultar</small></button>
      <button class="cb" data-r="passar" title="O rascunho passa a fazer parte do quadro">${ICON.restore}<small>Passar p/ quadro</small></button>
      <button class="cb rb-limpar" data-r="apagar" title="Apaga TODO o rascunho de uma vez (pede confirmação; Ctrl+Z desfaz). Para apagar só um pedaço, use a borracha">${ICON.trash}<small>Limpar rascunho</small></button>
      <button class="ib" data-r="x" title="Fechar a barra do rascunho (ela volta pelo botão de camadas, em cima)">${ICON.close}</button>`;
    if (min) bar.appendChild(min);
    bar.querySelector('[data-r="escrever"]').onclick = () => {
      noRascunho = !noRascunho;
      if (noRascunho && S.board.rascunhoOculto) { S.board.rascunhoOculto = false; scheduleSave(); }   // escrever num rascunho escondido confunde
      if (noRascunho && !isPen(tool) && !isHl(tool)) setTool(cfg.lastPen || 'pen0');
      toast(noRascunho ? 'Escrevendo no rascunho (moldura laranja)' : 'Escrevendo no quadro');
      syncToolbar(); requestRender();
    };
    bar.querySelector('[data-r="ver"]').onclick = () => {
      S.board.rascunhoOculto = !S.board.rascunhoOculto;
      if (S.board.rascunhoOculto) { noRascunho = false; sel = new Set([...sel].filter(id => !oculto(byId(id) || {}))); }
      scheduleSave(); syncToolbar(); requestRender();
    };
    bar.querySelector('[data-r="passar"]').onclick = () => {
      if (!contaRasc()) return toast('O rascunho está vazio');
      commit(S.items.map(i => { if (i.camada !== 'rascunho') return i; const { camada, ...r } = i; return r; }));
      S.board.rascunhoOculto = false; syncToolbar(); requestRender(); toast('O rascunho passou a fazer parte do quadro');
    };
    bar.querySelector('[data-r="imagem"]').onclick = () => { imagemNoRascunho = true; $('imgFile').click(); };
    bar.querySelector('[data-r="apagar"]').onclick = () => limparRascunho();
    bar.querySelector('[data-r="x"]').onclick = () => { cfg.rascBar = false; saveCfg(); montaRascBar(); syncToolbar(); };
  }
  syncRascBar(); placeBars();
}
const contaRasc = () => S ? S.items.filter(i => i.camada === 'rascunho').length : 0;
// apagar o rascunho inteiro pede confirmação (o botão se confundia com a borracha)
async function limparRascunho(depois) {
  const n = contaRasc();
  if (!n) return toast('O rascunho está vazio');
  const quais = n === 1 ? 'o único item' : `os ${n} itens`;
  if (!await confirmBox('Limpar o rascunho', `Apagar ${quais} do rascunho? O que está no quadro fica. Dá para desfazer com Ctrl+Z.`, 'Limpar rascunho', true)) return;
  commit(S.items.filter(i => i.camada !== 'rascunho'));
  sel = new Set([...sel].filter(id => byId(id)));
  syncToolbar(); requestRender(); toast(`Rascunho limpo (${n} ite${n === 1 ? 'm' : 'ns'}). Ctrl+Z desfaz.`);
  depois?.();
}
function syncRascBar() {
  const bar = $('rascbar');
  if (!bar || bar.hidden || !S) return;
  const n = contaRasc(), oc = !!S.board.rascunhoOculto;
  bar.querySelector('#rbN').textContent = `(${n} ite${n === 1 ? 'm' : 'ns'})`;
  bar.querySelector('[data-r="escrever"]').classList.toggle('active', noRascunho);
  bar.querySelector('#rbVer').textContent = oc ? 'Mostrar' : 'Ocultar';
  bar.querySelector('[data-r="ver"]').classList.toggle('active', oc);
}

function rascunhoPop(anchor) {
  const n = S.items.filter(i => i.camada === 'rascunho').length, oc = !!S.board.rascunhoOculto;
  showPop(anchor, `<h4>Rascunho</h4>
    <small style="color:#666">Uma camada à parte: o que for escrito com ela ligada pode ser escondido de uma vez e mostrado de novo.</small>
    <h4>Escrever no rascunho</h4><div class="seg"><button data-e="1" class="${noRascunho ? 'on' : ''}">Ligado</button><button data-e="0" class="${noRascunho ? '' : 'on'}">Desligado</button></div>
    <h4>Rascunho no quadro (${n} ite${n === 1 ? 'm' : 'ns'})</h4><div class="seg"><button data-v="1" class="${oc ? '' : 'on'}">Visível</button><button data-v="0" class="${oc ? 'on' : ''}">Oculto</button></div>
    <div class="menu" style="padding:8px 0 0"><button data-a="passar" ${n ? '' : 'disabled'}>${ICON.restore} Passar o rascunho para o quadro</button>
      <button data-a="apagar" class="danger" ${n ? '' : 'disabled'}>${ICON.trash} Limpar o rascunho</button></div>`, p => {
    const reabre = () => { syncToolbar(); requestRender(); hidePop(); rascunhoPop(anchor); };
    p.querySelectorAll('[data-e]').forEach(x => x.onclick = () => {
      noRascunho = x.dataset.e === '1';
      if (noRascunho && S.board.rascunhoOculto) { S.board.rascunhoOculto = false; scheduleSave(); }   // escrever num rascunho escondido confunde
      if (noRascunho && !isPen(tool) && !isHl(tool)) setTool(cfg.lastPen || 'pen0');
      reabre();
    });
    p.querySelectorAll('[data-v]').forEach(x => x.onclick = () => {
      S.board.rascunhoOculto = x.dataset.v === '0';
      if (S.board.rascunhoOculto) { noRascunho = false; sel = new Set([...sel].filter(id => !oculto(byId(id) || {}))); }
      scheduleSave(); reabre();
    });
    p.querySelector('[data-a="passar"]').onclick = () => { commit(S.items.map(i => { if (i.camada !== 'rascunho') return i; const { camada, ...r } = i; return r; })); S.board.rascunhoOculto = false; reabre(); toast('O rascunho passou a fazer parte do quadro'); };
    p.querySelector('[data-a="apagar"]').onclick = () => { hidePop(); limparRascunho(); };
  });
}

function laserPop(anchor) {
  const L = lz();
  showPop(anchor, `<h4>Ponteiro laser</h4>
    <h4>Cor</h4><div class="swatches">${LASER_CORES.map(x => `<button class="sw${x === L.cor ? ' on' : ''}" data-c="${x}" style="background:${x}" title="${corNome(x)}" aria-label="${corNome(x)}"></button>`).join('')}</div>
    <h4>Tamanho</h4><div class="seg">${[['P', 0.7], ['M', 1], ['G', 1.6], ['GG', 2.4]].map(([n, v]) => `<button data-t="${v}" class="${v === L.tam ? 'on' : ''}">${n}</button>`).join('')}</div>
    <h4>Rastro na tela</h4><div class="seg">${LASER_RASTROS.map(([n, v]) => `<button data-r="${v}" class="${v === L.rastro ? 'on' : ''}">${n}</button>`).join('')}</div>
    <h4>Formato</h4><div class="seg">${LASER_FORMAS.map(([k, n]) => `<button data-f="${k}" class="${k === L.forma ? 'on' : ''}">${n}</button>`).join('')}</div>
    <div class="row" style="justify-content:flex-end;margin-top:8px"><button class="btn" id="lzReset">Restaurar padrão</button></div>`, p => {
    const set = patch => { cfg.laser = { ...lz(), ...patch }; saveCfg(); hidePop(); laserPop(anchor); };
    p.querySelectorAll('[data-c]').forEach(x => x.onclick = () => set({ cor: x.dataset.c }));
    p.querySelectorAll('[data-t]').forEach(x => x.onclick = () => set({ tam: +x.dataset.t }));
    p.querySelectorAll('[data-r]').forEach(x => x.onclick = () => set({ rastro: +x.dataset.r }));
    p.querySelectorAll('[data-f]').forEach(x => x.onclick = () => set({ forma: x.dataset.f }));
    p.querySelector('#lzReset').onclick = () => { cfg.laser = null; saveCfg(); hidePop(); laserPop(anchor); };
  });
}

// barra de desenho: linhas, setas e formas simples num menu próprio, aberta de fábrica
const mostraDrawBar = () => cfg.drawBar !== false;
function montaDrawBar() {
  const bar = $('drawbar');
  if (!bar) return;
  bar.hidden = !mostraDrawBar();
  if (!bar.querySelector('[data-k]')) {
    const min = bar.querySelector('.bar-min');
    bar.innerHTML = DRAW_KINDS.map(([k, n]) => `<button class="cb" data-k="${k}" title="${n}: arraste no quadro">${ICON[k]}<small>${n.replace('Linha tracejada', 'Tracejada').replace('Seta tracejada', 'Seta trac.')}</small></button>`).join('')
      + `<button class="cb" data-fill title="Formas fechadas preenchidas com a cor clara">${ICON.color}<small>Preencher</small></button>`;
    if (min) bar.appendChild(min);
    bar.querySelectorAll('[data-k]').forEach(x => x.onclick = () => { shapeKind = x.dataset.k; hidePop(); setTool(tool === 'shape' && shapeKind === x.dataset.k && x.classList.contains('active') ? (cfg.lastPen || 'pen0') : 'shape'); });
    bar.querySelector('[data-fill]').onclick = () => { cfg.shapeFill = !cfg.shapeFill; saveCfg(); syncToolbar(); toast(cfg.shapeFill ? 'Formas preenchidas' : 'Formas só com contorno'); };
  }
  document.querySelector('#createbar [data-create="draw"]')?.classList.toggle('on', mostraDrawBar());
  placeBars();
}

function createClick(b) {
  const k = b.dataset.create;
  hidePop();
  if (k === 'text') { setTool(tool === 'text' ? 'pen0' : 'text'); toast('Toque no quadro para escrever'); }
  else if (k === 'note') notePop(b);
  else if (k === 'draw') { cfg.drawBar = !mostraDrawBar(); saveCfg(); montaDrawBar(); }
  else if (k === 'shapes') shapesPop(b);
  else if (k === 'image') $('imgFile').click();
  else if (k === 'pdf') $('slideFile').click();
  else if (k === 'cena') { if (cena) encerrarCena(); else iniciarCena(); }
}

// Captura (nome interno: cena). Uma janela, aba ou tela capturada fica por baixo do quadro e se mexe
// ao vivo; tudo se risca por cima. "Congelar" guarda a imagem do momento no quadro, travada e por baixo dos riscos.
let cena = null;   // {stream, video, mold, rect}: rect = moldura no mundo, como uma imagem
async function iniciarCena() {
  if (!navigator.mediaDevices?.getDisplayMedia) return toast('Este navegador não permite mostrar outra janela');
  let stream;
  try { stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false }); }
  catch { return; }   // o professor cancelou a escolha
  if (!S) { stream.getTracks().forEach(t => t.stop()); return; }
  const antes = cena?.rect;   // "Trocar" mantém a moldura no lugar
  encerrarCena(true);
  const video = document.createElement('video');
  video.id = 'cenaVid'; video.muted = true; video.autoplay = true; video.playsInline = true;
  video.srcObject = stream;
  $('board').insertBefore(video, $('cv'));
  const mold = document.createElement('div');
  mold.id = 'cenaMold';
  mold.innerHTML = '<div class="cm-tit" title="Arraste para mover a captura">Captura ao vivo</div><div class="cm-canto" title="Arraste para mudar o tamanho"></div>';
  $('board').appendChild(mold);
  const c = { stream, video, mold, rect: null };
  cena = c;
  // a moldura nasce no meio da tela (70%) quando o tamanho do vídeo chega; se a janela capturada muda de formato, só a altura acompanha
  const ajusta = () => {
    if (cena !== c || !video.videoWidth || !S) return;
    const vw = video.videoWidth, vh = video.videoHeight, z = S.view.zoom;
    if (!c.rect) {
      const base = antes || (() => { const k = Math.min(W * 0.7 / vw, H * 0.7 / vh), a = toWorld((W - vw * k) / 2, (H - vh * k) / 2); return { x: a.x, y: a.y, w: vw * k / z }; })();
      c.rect = { x: base.x, y: base.y, w: base.w, h: base.w * vh / vw };
    } else c.rect.h = c.rect.w * vh / vw;
    requestRender();
  };
  video.addEventListener('loadedmetadata', ajusta);
  video.addEventListener('resize', ajusta);
  video.play().catch(() => {});
  arrastoCena(mold.querySelector('.cm-tit'), (r, dx, dy) => { r.x += dx; r.y += dy; });
  arrastoCena(mold.querySelector('.cm-canto'), (r, dx) => { const k = r.h / r.w; r.w = Math.max(80 / S.view.zoom, r.w + dx); r.h = r.w * k; });
  stream.getVideoTracks()[0]?.addEventListener('ended', () => { if (cena === c) encerrarCena(); });
  montaCenaBar(); syncToolbar(); requestRender();
  toast('Captura ao vivo: risque por cima. Arraste a faixa azul para mover e o canto para o tamanho. A faixa do navegador some em "Ocultar"', 'comum');
}
// posiciona o vídeo e a moldura (tela) a partir do retângulo no mundo
function posCena() {
  const r = cena?.rect;
  if (!r) return;
  const a = toScreen(r.x, r.y), z = S.view.zoom;
  for (const el of [cena.video, cena.mold]) Object.assign(el.style, { left: a.x + 'px', top: a.y + 'px', width: r.w * z + 'px', height: r.h * z + 'px', display: 'block' });
}
function arrastoCena(el, muda) {
  el.addEventListener('pointerdown', e => {
    if (!cena?.rect) return;
    e.preventDefault(); e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    let px = e.clientX, py = e.clientY;
    const move = ev => {
      if (!cena?.rect) return;
      const z = S.view.zoom;
      muda(cena.rect, (ev.clientX - px) / z, (ev.clientY - py) / z);
      px = ev.clientX; py = ev.clientY;
      requestRender();
    };
    const fim = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', fim); el.removeEventListener('pointercancel', fim); };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', fim);
    el.addEventListener('pointercancel', fim);
  });
}
function encerrarCena(trocando) {
  if (!cena) return;
  cena.stream.getTracks().forEach(t => t.stop());
  cena.video.remove(); cena.mold.remove();
  cena = null;
  if (!trocando) { montaCenaBar(); if (S) { syncToolbar(); requestRender(); } }
}
async function congelarCena() {
  const v = cena?.video, r = cena?.rect;
  if (!v?.videoWidth || !r) return toast('A captura ainda não começou');
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const blob = await new Promise(res => c.toBlob(res, 'image/png'));
  if (!blob || !S) return;
  const alvo = S, src = await uploadAsset(blob);
  if (S !== alvo) return;
  // a imagem fica no lugar da moldura, travada, por cima das outras imagens travadas (PDF, capturas antigas) e por baixo dos riscos
  const it = { id: newId(), type: 'image', locked: true, src, x: r.x, y: r.y, w: r.w, h: r.h };
  const k = S.items.findIndex(i => !(i.type === 'image' && i.locked)), pos = k < 0 ? S.items.length : k;
  commit([...S.items.slice(0, pos), it, ...S.items.slice(pos)]);
  encerrarCena();
  toast('Captura congelada no quadro. Ctrl+Z desfaz');
}
function montaCenaBar() {
  const bar = $('cenabar');
  if (!bar) return;
  bar.hidden = !cena || !S;
  if (!bar.querySelector('[data-c]')) {
    const min = bar.querySelector('.bar-min');
    bar.innerHTML = `<span class="cn-tit">Captura ao vivo <small>experimental</small></span>
      <button class="cb" data-c="trocar" title="Escolher outra janela, aba ou tela">${ICON.cena}<small>Trocar</small></button>
      <button class="cb" data-c="congelar" title="Guarda a imagem de agora no quadro, por baixo dos riscos, e encerra a captura">${ICON.image}<small>Congelar</small></button>
      <button class="cb" data-c="encerrar" title="Encerra a captura. Os riscos continuam no quadro">${ICON.close}<small>Encerrar</small></button>`;
    if (min) bar.appendChild(min);
    bar.querySelector('[data-c="trocar"]').onclick = () => iniciarCena();
    bar.querySelector('[data-c="congelar"]').onclick = () => congelarCena();
    bar.querySelector('[data-c="encerrar"]').onclick = () => encerrarCena();
  }
  placeBars();
}

function notePop(anchor) {
  showPop(anchor, `<h4>Nota adesiva</h4><div class="swatches" style="grid-template-columns:repeat(6,26px)">${NOTE_COLORS.map(c => `<button class="sw sq" data-c="${c}" style="background:${c}"></button>`).join('')}</div>`,
    p => p.querySelectorAll('[data-c]').forEach(x => x.onclick = () => { hidePop(); addNote(x.dataset.c); }), 'right');
}

// formas desenhadas arrastando; as variantes de linha/seta viram kind + {both, dash}
const DRAW_KINDS = [['line', 'Linha'], ['lined', 'Linha tracejada'], ['arrow', 'Seta'], ['arrow2', 'Seta dupla'], ['arrowd', 'Seta tracejada'],
  ['rect', 'Retângulo'], ['ellipse', 'Elipse'], ['triangle', 'Triângulo'], ['cota', 'Cota']];
const SHAPE_COLORS = ['#000000', '#e81224', '#0078d4', '#16c60c', '#f7630c', '#886ce4', '#7a7574', '#ffffff'];
const KIND_OF = { lined: { kind: 'line', dash: true }, arrow2: { kind: 'arrow', both: true }, arrowd: { kind: 'arrow', dash: true },
  cota: { kind: 'arrow', both: true, cota: true } };
const isLineKind = k => ['line', 'arrow'].includes(KIND_OF[k]?.kind || k);

// disciplina de cada forma (para a busca mostrar de onde vem)
const RECENTES = '__recentes';
const VITRINE = '__vitrine';   // primeira tela do catálogo: destaques das disciplinas marcadas
const SHAPE_GROUP_OF = new Map(SHAPE_GROUPS.flatMap(g => g.secoes.flatMap(([, list]) => list.map(f => [f[0], g.nome]))));

function shapesPop(anchor) {
  const grupos = gruposVisiveis();   // as disciplinas que o professor escolheu mostrar
  const tab = grupos.some(g => g.id === cfg.shapeTab) ? cfg.shapeTab : grupos[0].id;
  const groupHtml = id => {
    const g = SHAPE_GROUPS.find(x => x.id === id);
    const mais = (g.destaques || []).map(shapeById).filter(Boolean);   // "Mais usadas" no topo da aba
    const esp = ESPECIAIS.filter(e => e.grupo === id);
    return (mais.length ? `<div class="shp-sec shp-mais">⚑ Mais usadas</div>${mais.map(f => cell(f)).join('')}` : '')
      + (esp.length ? `<div class="shp-sec">Especiais (coloridos)</div>${esp.map(e => espCell(e)).join('')}` : '')
      + g.secoes.map(([n, list]) => `<div class="shp-sec">${esc(n)}</div>${list.map(f => cell(f)).join('')}`).join('');
  };
  const espCell = (e, g) => `<button class="libitem shp" data-esp="${e.id}" title="${esc(e.nome)}"><img src="${svgDataUrl(e.make().svg)}" alt=""><span>${esc(e.nome)}${g ? `<small>${esc(g)}</small>` : ''}</span></button>`;
  const cell = ([id, n], g) => `<button class="libitem shp" data-lib="${id}" title="${esc(n)}${g ? ' (' + esc(g) + ')' : ''}"><img src="${svgDataUrl(shapeSvg(id, '#323130').svg)}" alt=""><span>${esc(n)}${g ? `<small>${esc(g)}</small>` : ''}</span></button>`;
  const TAMS = [['p', 'P'], ['m', 'M'], ['g', 'G']], tam = cfg.shpTam || 'm';
  showPop(anchor, `<div class="shp-topo">
      <input class="shp-busca" id="sFind" placeholder="Procurar forma (ex.: válvula, bomba, resistor)…">
      <div class="row shp-cor"><span>Cor:</span><button class="sw-txt${cfg.shapeColor ? '' : ' on'}" data-sc="" title="Usar a cor da caneta atual">da caneta</button>${SHAPE_COLORS.map(c => `<button class="sw${cfg.shapeColor === c ? ' on' : ''}" data-sc="${c}" style="background:${c}" title="${corNome(c)}"></button>`).join('')}</div>
      <div class="seg shp-tam" title="Tamanho das miniaturas">${TAMS.map(([k, n]) => `<button data-tam="${k}" class="${k === tam ? 'on' : ''}">${n}</button>`).join('')}</div>
      <button class="btn shp-disc" id="sDisc" title="Escolher quais áreas aparecem aqui (todas continuam na busca)">Áreas…</button>
      <button class="btn shp-amplia" id="sBig" title="${cfg.shapesBig ? 'Voltar ao tamanho normal' : 'Usar a tela inteira'}">${cfg.shapesBig ? '⤡ Reduzir' : '⤢ Ampliar'}</button>
    </div>
    <div class="shp-corpo"><nav class="shp-arvore" id="sTree" aria-label="Áreas e disciplinas"></nav><div class="libgrid shp-grid" id="sGrid"></div></div>`,
    p => {
      p.classList.add('shp-pop', 'shp-t-' + tam);
      p.classList.toggle('shp-big', !!cfg.shapesBig);
      p.querySelector('#sBig').onclick = () => { cfg.shapesBig = !cfg.shapesBig; saveCfg(); hidePop(); shapesPop(anchor); };
      p.querySelector('#sDisc').onclick = async () => { hidePop(); if (await escolherDisciplinas()) shapesPop(anchor); };
      p.querySelectorAll('[data-tam]').forEach(x => x.onclick = () => {
        cfg.shpTam = x.dataset.tam; saveCfg();
        p.classList.remove('shp-t-p', 'shp-t-m', 'shp-t-g'); p.classList.add('shp-t-' + x.dataset.tam);
        p.querySelectorAll('[data-tam]').forEach(y => y.classList.toggle('on', y === x));
      });
      p.querySelectorAll('[data-sc]').forEach(x => x.onclick = () => {
        cfg.shapeColor = x.dataset.sc || null; saveCfg();
        p.querySelectorAll('[data-sc]').forEach(y => y.classList.toggle('on', y === x));
      });
      const grid = p.querySelector('#sGrid'), tree = p.querySelector('#sTree');
      const bind = () => {
        grid.querySelectorAll('[data-lib]').forEach(b => b.onclick = () => { hidePop(); insertLibShape(b.dataset.lib); });
        grid.querySelectorAll('[data-esp]').forEach(b => b.onclick = () => { hidePop(); insertEspecial(b.dataset.esp); });
      };
      // árvore: áreas (raízes) com as disciplinas (ramos); com até 8 disciplinas visíveis, lista simples
      const areas = areasVisiveis(), usaAreas = grupos.length > 8;
      const areaDe = id => areas.find(([, gs]) => gs.some(g => g.id === id))?.[0];
      const recentes = () => (cfg.recentShapes || []).map(shapeById).filter(Boolean);
      const COR_AREA = ['#0f6cbd', '#c239b3', '#107c10', '#ca5010', '#8764b8', '#038387', '#986f0b', '#c50f1f', '#5c2e91', '#486860'];
      tree.innerHTML = `<button class="shp-raiz shp-rec" data-tab="${VITRINE}" title="O melhor de cada disciplina que você marcou"><span class="shp-ico">▦</span>Vitrine</button>`
        + `<button class="shp-raiz shp-rec" data-tab="${RECENTES}" title="Formas usadas por último"><span class="shp-ico">↺</span>Recentes</button>`
        + (usaAreas
          ? areas.map(([n, gs], i) => `<div class="shp-ramo" data-ramo="${esc(n)}" style="--c:${COR_AREA[i % COR_AREA.length]}">
              <button class="shp-raiz" data-area="${esc(n)}"><span class="shp-ico"></span><span class="shp-nome">${esc(n)}</span><span class="shp-chev">›</span></button>
              <div class="shp-galhos">${gs.map(g => `<button data-tab="${g.id}">${esc(g.nome)}</button>`).join('')}</div></div>`).join('')
          : `<div class="shp-ramo aberto" style="--c:${COR_AREA[0]}"><div class="shp-galhos">${grupos.map(g => `<button data-tab="${g.id}">${esc(g.nome)}</button>`).join('')}</div></div>`);
      const abreRamo = (area, so = true) => tree.querySelectorAll('.shp-ramo[data-ramo]').forEach(r => r.classList.toggle('aberto', r.dataset.ramo === area || (!so && r.classList.contains('aberto'))));
      const mostra = id => {   // id de disciplina ou RECENTES
        p.querySelector('#sFind').value = '';
        if (id === VITRINE) {
          grid.innerHTML = disciplinasEmDestaque().map(g => {
            const mais = (g.destaques || []).slice(0, 6).map(shapeById).filter(Boolean);
            return mais.length ? `<button class="shp-sec shp-sec-link" data-ir="${g.id}" title="Abrir ${esc(g.nome)}">${esc(g.nome)} ›</button>${mais.map(f => cell(f)).join('')}` : '';
          }).join('');
          grid.querySelectorAll('[data-ir]').forEach(b => b.onclick = () => abreTab(b.dataset.ir));
        } else if (id === RECENTES) {
          const r = recentes();
          grid.innerHTML = r.length ? `<div class="shp-sec">Usadas por último</div>` + r.map(f => cell(f, SHAPE_GROUP_OF.get(f[0]))).join('')
            : '<p class="muted">As formas que você inserir aparecem aqui, para achar de novo rápido.</p>';
        } else grid.innerHTML = groupHtml(id);
        grid.scrollTop = 0; bind();
        // a cor da área vale também para os títulos das seções das formas
        const ramo = id === RECENTES || id === VITRINE ? null : usaAreas ? tree.querySelector(`.shp-ramo[data-ramo="${CSS.escape(areaDe(id) || '')}"]`) : tree.querySelector('.shp-ramo');
        grid.style.setProperty('--c', ramo ? ramo.style.getPropertyValue('--c') : 'var(--accent)');
        tree.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === id));
        tree.querySelectorAll('[data-area]').forEach(b => b.classList.toggle('on', id !== RECENTES && id !== VITRINE && b.dataset.area === areaDe(id)));
        if (usaAreas && id !== RECENTES && id !== VITRINE) abreRamo(areaDe(id));
      };
      const abreTab = id => { cfg.shapeTab = id; if (id !== RECENTES && id !== VITRINE && usaAreas) { cfg.shapeTabPorArea = { ...(cfg.shapeTabPorArea || {}), [areaDe(id)]: id }; } saveCfg(); mostra(id); };
      tree.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => abreTab(b.dataset.tab));
      tree.querySelectorAll('[data-area]').forEach(b => b.onclick = () => {
        const a = b.dataset.area, ramo = b.closest('.shp-ramo');
        if (ramo.classList.contains('aberto') && b.classList.contains('on')) { ramo.classList.remove('aberto'); return; }   // toque de novo recolhe
        const lista = areas.find(([n]) => n === a)[1], lembrada = cfg.shapeTabPorArea?.[a];
        abreTab(lista.some(g => g.id === lembrada) ? lembrada : lista[0].id);
      });
      const inicial = cfg.shapeTab === RECENTES ? RECENTES : !cfg.shapeTab || cfg.shapeTab === VITRINE ? VITRINE : tab;
      mostra(inicial);
      tree.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
      const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const find = p.querySelector('#sFind');
      find.oninput = () => {
        const q = plain(find.value.trim());
        if (!q) return mostra(cfg.shapeTab === RECENTES || cfg.shapeTab === VITRINE ? cfg.shapeTab : (grupos.some(g => g.id === cfg.shapeTab) ? cfg.shapeTab : tab));
        tree.querySelectorAll('.on').forEach(y => y.classList.remove('on'));
        const hits = ALL_SHAPES.filter(s => plain(s[1]).includes(q));
        const esp = ESPECIAIS.filter(e => plain(e.nome).includes(q)), n = hits.length + esp.length;
        grid.innerHTML = n ? `<div class="shp-sec">${n} forma${n > 1 ? 's' : ''}</div>`
          + esp.map(e => espCell(e, SHAPE_GROUPS.find(g => g.id === e.grupo)?.nome)).join('') + hits.map(f => cell(f, SHAPE_GROUP_OF.get(f[0]))).join('')
          : '<p class="muted">Nenhuma forma com esse nome.</p>'; bind();
      };
      find.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') hidePop(); });
      setTimeout(() => find.focus(), 50);
      bind();
    }, 'right');
}

// busca rápida de formas (tecla /): digita o nome e a forma entra no centro da tela, sem abrir menus
const semAcento = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export function procurarFormas(texto, max = 12) {
  const termos = semAcento(texto).split(/\s+/).filter(Boolean);
  if (!termos.length) return [];
  const todas = [...ESPECIAIS.map(e => ({ id: e.id, nome: e.nome, esp: true, grupo: SHAPE_GROUPS.find(g => g.id === e.grupo)?.nome })),
    ...ALL_SHAPES.map(f => ({ id: f[0], nome: f[1], grupo: SHAPE_GROUP_OF.get(f[0]) }))];
  return todas.map(f => ({ f, n: semAcento(f.nome) }))
    .filter(({ n }) => termos.every(t => n.includes(t)))
    .sort((a, b) => (b.n.startsWith(termos[0]) - a.n.startsWith(termos[0])) || a.n.length - b.n.length)
    .slice(0, max).map(({ f }) => f);
}
function buscaRapida() {
  if (document.querySelector('.br-caixa')) return;
  const caixa = document.createElement('div');
  caixa.className = 'br-caixa';
  caixa.setAttribute('role', 'dialog');
  caixa.setAttribute('aria-label', 'Procurar forma');
  caixa.innerHTML = `<input class="br-campo" placeholder="Procurar forma (ex.: bomba, decantador, resistor, béquer)…" aria-label="Nome da forma">
    <div class="br-lista" role="listbox"></div>
    <small class="br-dica">Enter põe a forma escolhida · ↑ ↓ escolhem · Esc fecha · o catálogo completo fica em Formas</small>`;
  document.body.appendChild(caixa);
  const campo = caixa.querySelector('input'), lista = caixa.querySelector('.br-lista');
  let achadas = [], atual = 0;
  const fecha = () => caixa.remove();
  const poe = f => { fecha(); if (f.esp) insertEspecial(f.id); else insertLibShape(f.id); };
  const pinta = () => {
    lista.innerHTML = achadas.length ? achadas.map((f, i) => `<button class="br-item${i === atual ? ' on' : ''}" data-i="${i}" role="option" title="${esc(f.nome)}">
        <img src="${svgDataUrl(f.esp ? ESPECIAIS.find(e => e.id === f.id).make().svg : shapeSvg(f.id, '#323130').svg)}" alt="">
        <span>${esc(f.nome)}</span><small>${esc(f.grupo || '')}</small></button>`).join('')
      : campo.value.trim() ? '<p class="br-nada">Nenhuma forma com esse nome. Tente outra palavra.</p>' : '';
    lista.querySelectorAll('[data-i]').forEach(b => b.onclick = () => poe(achadas[+b.dataset.i]));
  };
  campo.oninput = () => { achadas = procurarFormas(campo.value); atual = 0; pinta(); };
  campo.onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Escape') fecha();
    else if (e.key === 'Enter' && achadas[atual]) poe(achadas[atual]);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (achadas.length) { atual = (atual + (e.key === 'ArrowDown' ? 1 : -1) + achadas.length) % achadas.length; pinta(); }
    }
  };
  campo.onblur = () => setTimeout(() => { if (!caixa.contains(document.activeElement)) fecha(); }, 150);
  setTimeout(() => campo.focus(), 0);
}

// forma da biblioteca: entra no centro da tela, no tamanho natural, na cor da caneta, já selecionada
function recolorLib(it, color) {
  const m = shapeSvg(it.lib, color, { semTexto: !!it.semLegendas });
  return m ? { ...it, tint: color, src: svgDataUrl(m.svg) } : it;
}
// Legendas: esconde ou mostra os textos do desenho (exercício de "complete o desenho"); item novo, entra no histórico
const libComTexto = it => it?.type === 'image' && !!it.lib && temTexto(it.lib);
function alternaLegendas(ids) {
  const alvos = S.items.filter(i => ids.has(i.id) && libComTexto(i));
  if (!alvos.length) return;
  const esconder = alvos.some(i => !i.semLegendas);   // misturado: esconde em todas
  commit(S.items.map(i => {
    if (!ids.has(i.id) || !libComTexto(i)) return i;
    const { semLegendas, ...resto } = i;
    const n = esconder ? { ...resto, semLegendas: true } : resto;
    // quadro antigo sem `tint`: a cor sai do próprio src gravado
    const cor = i.tint || decodeURIComponent(i.src || '').match(/stroke="(#[0-9a-fA-F]{3,8})"/)?.[1] || '#1b1b1b';
    const m = shapeSvg(i.lib, cor, { semTexto: esconder });
    return m ? { ...n, tint: cor, src: svgDataUrl(m.svg) } : n;
  }));
  toast(esconder ? 'Legendas escondidas. Ctrl+Z desfaz.' : 'Legendas de volta.');
}

// apaga tudo de uma vez: só a página da tela, só o que foi escrito (PDF/slides ficam) ou tudo mesmo; dá para desfazer
async function clearBoard() {
  const pages = PG.isPages(S.board) && S.board.layout.count > 1;
  if (!S.items.length && !pages) return toast('O quadro já está limpo');
  // as notas do professor (P64 i) ficam como o PDF/slides: só "Tudo" as apaga
  const locked = S.items.filter(i => i.locked || i.travado || NT.ehNota(i));
  let modo = 'escrita';
  if (locked.length || pages) {
    const ops = [];
    const pg = pages ? curPage() : -1;
    const daPagina = pages ? S.items.filter(i => !i.locked && !i.travado && !NT.ehNota(i) && PG.pageOf(S.board.layout, i) === pg) : [];
    if (daPagina.length) ops.push(['pagina', `Só o que foi escrito na página ${pg + 1} (a que está na tela)`]);
    if (locked.length < S.items.length) ops.push(['escrita', locked.length ? 'Só o que foi escrito (o PDF/slides ficam)' : 'Só o que foi escrito (as páginas ficam)']);
    ops.push(['tudo', 'Tudo, inclusive PDF/slides e páginas extras', true]);
    modo = await choiceBox('Limpar o quadro', 'O que apagar? Dá para desfazer com Ctrl+Z.', ops);
    if (!modo) return;
  } else if (!await confirmBox('Limpar o quadro', 'Apagar tudo o que está neste quadro? Dá para desfazer com Ctrl+Z.', 'Limpar', true)) return;
  clearSel();
  if (modo === 'pagina') {
    const pg = curPage(), L = S.board.layout;
    commit(S.items.filter(i => i.locked || i.travado || NT.ehNota(i) || PG.pageOf(L, i) !== pg));
    return toast(`Página ${pg + 1} limpa. Ctrl+Z desfaz.`);
  }
  if (modo === 'tudo' && PG.isPages(S.board)) {
    const L = S.board.layout, step = L.h + L.gap;
    commit([], { ...L, count: 1 });
    // só a 1ª página fica: os marcadores das outras saem junto, e o Ctrl+Z os traz de volta (Ordem 25)
    marcadoresSeguem(y => Math.floor((y + L.gap / 2) / step) === 0 ? y : null);
    goToPage(0, present); refreshPanel(); updatePageBar();
  }
  else commit(modo === 'tudo' ? [] : locked);
  toast('Quadro limpo. Ctrl+Z desfaz.');
}

// item especial (colorido, com fundo próprio): entra no centro da tela, no máximo 70% dela
function insertEspecial(id) {
  const e = ESPECIAIS.find(x => x.id === id);
  if (!e) return;
  const { svg, w, h } = e.make();
  const z = S.view.zoom, k = Math.min(1, (W * 0.7) / w, (H * 0.7) / h) / z, c = toWorld(W / 2, H / 2);
  const it = { id: newId(), type: 'image', src: svgDataUrl(svg), x: c.x - w * k / 2, y: c.y - h * k / 2, w: w * k, h: h * k };
  commit([...S.items, it]);
  sel = new Set([it.id]);
  setTool('select');
}
// forma escolhida fora do quadro (vitrine ou catálogo da galeria): entra no meio da tela, selecionada
export function inserirForma(id) { if (isOpen()) insertLibShape(id); }
function insertLibShape(id) {
  cfg.recentShapes = [id, ...(cfg.recentShapes || []).filter(x => x !== id)].slice(0, 24); saveCfg();   // "↺ Recentes"
  const tint = cfg.shapeColor || textColor();
  const m = shapeSvg(id, tint);
  if (!m) return;
  const z = S.view.zoom, c = toWorld(W / 2, H / 2), w = m.w / z, h = m.h / z;
  const it = { id: newId(), type: 'image', src: svgDataUrl(m.svg), x: c.x - w / 2, y: c.y - h / 2, w, h, lib: id, tint };
  commit([...S.items, it]);
  sel = new Set([it.id]);
  setTool('select');
}

// cor como aparece na tela (preto vira branco em fundo escuro)
function inkShown(c) { return c === '#000000' && S && R.isDark(S.board.background.color) ? '#ffffff' : c; }
function textColor() {
  const c = currentInk().color;
  return c === '#ffffff' && S && !R.isDark(S.board.background.color) ? '#000000' : c;
}

function currentInk() {
  const t = isPen(tool) ? tool : (cfg.lastPen || 'pen0');
  return cfg.tools[t] || cfg.tools.pen0;
}

// ================= histórico e salvamento =================
function commit(items, layout) {
  if (noRascunho && !S.board.rascunhoOculto) {
    const antes = new Set(S.items.map(i => i.id));
    items = items.map(i => antes.has(i.id) || i.camada === 'rascunho' || NT.ehNota(i) ? i : { ...i, camada: 'rascunho' });
  }
  undoStack.push(histEntry());
  if (undoStack.length > 400) undoStack.shift();
  redoStack = [];
  S.items = items;
  if (layout !== undefined) S.board.layout = layout;
  changed();
  syncRascBar();
}
const histEntry = () => ({ items: S.items, layout: S.board.layout, bg: S.board.background });
function restore(entry) {
  S.items = entry.items; S.board.layout = entry.layout;
  if (entry.bg && entry.bg !== S.board.background) { S.board.background = entry.bg; syncToolbar(); }
}
function changedSemHistorico() {
  for (const id of [...sel]) if (!byId(id)) sel.delete(id);
  updatePageBar();
  refreshPanel();
  requestRender();
  scheduleSave();
}
function changed() {
  for (const id of [...sel]) if (!byId(id)) sel.delete(id);
  updatePageBar();
  syncRevelar();
  refreshPanel();
  updateUndo();
  requestRender();
  scheduleSave();
}
function undo() {
  if (!undoStack.length) return;
  pendingBeauty = []; clearTimeout(beautyTimer);
  const e = undoStack.pop(), atual = histEntry();
  if (e.mk) atual.mk = e.mk;   // páginas inseridas ou excluídas: os marcadores voltam junto (D1 das provas da 1.17.0)
  redoStack.push(atual);
  restore(e);
  if (e.mk) trocarMarcadores(e.mk.depois, e.mk.antes);
  changed();
  avisoAcao('Desfeito', { label: 'Refazer', fn: redo });
}
// avisos de ações repetidas (desfazer, apagar o último item): desligados de fábrica, porque cobriam o quadro na aula
function avisoAcao(msg, act) {
  if (cfg.avisoDesfazer === 'curto') toast(msg, 'breve');
  else if (cfg.avisoDesfazer === 'normal') toast(msg, 'botao', act);
}
function redo() {
  if (!redoStack.length) return;
  const e = redoStack.pop(), atual = histEntry();
  if (e.mk) atual.mk = e.mk;
  undoStack.push(atual);
  restore(e);
  if (e.mk) trocarMarcadores(e.mk.antes, e.mk.depois);
  changed();
}
function updateUndo() {
  $('bUndo').disabled = !undoStack.length;
  $('bRedo').disabled = !redoStack.length;
}

function scheduleSave() {
  if (!S) return;
  dirtyVer++;
  $('bStatus').textContent = 'Editando…';
  $('bStatus').classList.remove('err');
  clearTimeout(saveTimer);
  // pausa de 500 ms, mas no máximo 3 s desde a primeira mudança não gravada (salvar.js, auditoria GL-M1)
  if (pendenteDesde === null) pendenteDesde = Date.now();
  saveTimer = setTimeout(doSave, atrasoDeGravacao(Date.now(), pendenteDesde));
}

const snapshot = () => ({ id: S.id, state: S, ver: dirtyVer, board: { ...S.board, items: S.items, view: { ...S.view } } });

// miniatura separada do salvamento (não atrasa a gravação dos traços)
function scheduleThumb(id) {
  if (thumbTimer) return;
  thumbTimer = setTimeout(async () => { thumbTimer = 0; if (S?.id === id) await saveThumbNow(); }, 4000);
}
async function saveThumbNow() {
  if (!S) return;
  // a miniatura é do conteúdo já gravado e vai com a revisão dele: com mudança por gravar, espera a gravação; uma
  // miniatura atrasada de uma revisão anterior é recusada pelo servidor (provas da 1.16.2, B3; P63)
  if (dirtyVer !== savedVer || saving) { scheduleThumb(S.id); return; }
  const id = S.id, rev = S.board._rev || 0, ver = dirtyVer, board = { ...S.board, items: visiveis() };   // sem o escondido nem o rascunho oculto
  const v = S.view, tela = { x: -v.x / v.zoom, y: -v.y / v.zoom, w: W / v.zoom, h: H / v.zoom };
  // enquadra o que está desenhado na parte visível (um rabisco perdido longe não encolhe a prévia)
  let box = null;
  for (const i of S.items) {
    const b = R.bbox(i);
    if (!R.boxesTouch(b, tela)) continue;
    const x0 = Math.max(b.x, tela.x), y0 = Math.max(b.y, tela.y), x1 = Math.min(b.x + b.w, tela.x + tela.w), y1 = Math.min(b.y + b.h, tela.y + tela.h);
    box = box ? { x0: Math.min(box.x0, x0), y0: Math.min(box.y0, y0), x1: Math.max(box.x1, x1), y1: Math.max(box.y1, y1) } : { x0, y0, x1, y1 };
  }
  if (box) {
    const pad = 30 / v.zoom, w = Math.max(box.x1 - box.x0 + 2 * pad, tela.w / 4), h = Math.max(box.y1 - box.y0 + 2 * pad, tela.h / 4);
    box = { x: (box.x0 + box.x1) / 2 - w / 2, y: (box.y0 + box.y1) / 2 - h / 2, w, h };
  }
  try {
    const c = await PG.boardThumb(board, 480, 270, box);
    if (S?.id === id && dirtyVer !== ver) { scheduleThumb(id); return; }   // mudou enquanto desenhava
    await saveThumb(id, c.toDataURL('image/png'), rev);
  } catch {}
}

async function retryFailed() {
  clearTimeout(retryTimer);
  retryTimer = 0;
  if (saving) { retryTimer = setTimeout(retryFailed, 4000); return; }
  for (const [id, f] of [...failedSnaps]) {
    if (f.conflict) continue; // conflito exige decisão; nunca sobrescrever automaticamente
    const snap = S === f.state && dirtyVer > f.ver ? snapshot() : f;
    failedSnaps.set(id, snap);
    await writeSnapshot(snap);
  }
  if (savePending) { savePending = false; await doSave(); }
  clearTimeout(retryTimer);
  if ([...failedSnaps.values()].some(f => !f.conflict)) retryTimer = setTimeout(retryFailed, 4000);
}

let itensGravados = null;   // os itens da última gravação bem-sucedida (ou do quadro como abriu)
// e os outros dados do quadro nessa hora (título, rascunho oculto, fundo...): um conflito só é "só de vista" se nada disso
// mudou também; sem a vista, a revisão e o que já vem do disco (marcadores, _meta)
const dadosDoQuadro = b => { const { items, view, _rev, marcadores, _mkv, _meta, updated, ...resto } = b || {}; return JSON.stringify(resto); };
let dadosGravados = null;
// D1: traz o quadro do disco (com o que a outra janela gravou) e mantém a vista desta janela; a vista vai na próxima
// gravação, já na revisão nova. Só quando esta janela não tem conteúdo por gravar (quem chama confere)
async function reconciliar(snap) {
  try {
    const fresh = await loadBoard(snap.id);
    if (S !== snap.state || S.items !== itensGravados || dadosDoQuadro(S.board) !== dadosGravados) return false;   // mudou algo enquanto buscava: conflito de verdade
    const vista = { ...S.view }, antes = S.board;
    S.board = { ...fresh, view: vista };
    // marcadores: a mesma regra da gravação (Ordem 26). Com pedidos na fila, ou com um pedido que voltou depois desta
    // leitura (versão menor), fica a lista da tela, que é a mais nova
    if (naFilaMarcadores || (fresh._mkv || 0) < (antes._mkv || 0)) {
      if (antes.marcadores) S.board.marcadores = antes.marcadores; else delete S.board.marcadores;
      if (antes._mkv != null) S.board._mkv = antes._mkv; else delete S.board._mkv;
    }
    S.items = Array.isArray(fresh.items) ? fresh.items : [];
    itensGravados = S.items; dadosGravados = dadosDoQuadro(S.board);
    undoStack = []; redoStack = []; sel = new Set();   // o desfazer apontava para o quadro de antes
    failedSnaps.delete(snap.id);
    syncSaveError(); updateUndo(); updatePageBar(); syncToolbar(); syncFitas(); requestRender();
    vistaPendente = true; scheduleSave();
    toast('O quadro foi atualizado com o que a outra janela gravou', 'comum');
    return true;
  } catch { return false; }
}
// D2: uma imagem falhou; pode ser o código da sessão trocado (servidor reaberto). Confere: se renovou, pede as imagens
// de novo já; se ainda não vale, confere de 2 em 2 s por até 2 minutos (a janela do programa entrega o cookie novo)
let vigiandoSessao = false;
async function vigiarSessao() {
  if (vigiandoSessao) return;
  vigiandoSessao = true;
  try {
    for (let k = 0; k < 60; k++) {
      const s = await conferirSessao();
      if (s.ok) return;   // vale (renovada agora ou por outro pedido, que já pediu as imagens de novo); senão, a falha é outra
      await new Promise(r => setTimeout(r, 2000));
    }
  } finally { vigiandoSessao = false; }
}

async function writeSnapshot(snap) {
  saving = true;
  const st = $('bStatus');
  if (S === snap.state) st.textContent = 'Salvando…';
  try {
    const res = await saveBoard(snap.id, snap.board, null);
    snap.state.board._rev = snap.board._rev;
    if (S === snap.state) { itensGravados = snap.board.items; dadosGravados = dadosDoQuadro(snap.board); }
    // marcadores: os do arquivo (a galeria pode ter mudado com o quadro aberto; P65). Com pedidos na fila, os do
    // arquivo ainda são os de antes: a última resposta da fila é que atualiza. E uma gravação lida antes de um pedido
    // que já voltou traz uma versão menor: fica a da tela (Ordem 25)
    if (Array.isArray(res?.marcadores) && !naFilaMarcadores && (res.mkv || 0) >= (snap.state.board._mkv || 0)) {
      snap.state.board._mkv = res.mkv || 0;
      snap.state.board.marcadores = res.marcadores;
      if (S === snap.state) syncFitas();
    }
    if (snap.board._meta && snap.board._meta !== snap.state.board._meta) {   // renomeado/movido pela galeria
      Object.assign(snap.state.board, { _meta: snap.board._meta, title: snap.board.title });
      if (snap.board.folder) snap.state.board.folder = snap.board.folder; else delete snap.state.board.folder;
      if (S === snap.state && document.activeElement !== $('bTitle')) {
        $('bTitle').value = snap.board.title === 'Sem título' ? '' : snap.board.title; $('bTitle').title = snap.board.title;
        document.title = snap.board.title + ' — Giz Livre';
      }
    }
    if (failedSnaps.get(snap.id) === snap) failedSnaps.delete(snap.id);
    if (S === snap.state) {
      savedVer = snap.ver;
      if (savedVer === dirtyVer) { st.textContent = 'Salvo'; st.classList.remove('err'); }
    }
    syncSaveError();
    scheduleThumb(snap.id);
  } catch (e) {
    // conflito só de vista: esta janela não mudou o conteúdo desde a última gravação (só apresentou), e a outra gravou.
    // Recarrega o quadro do disco e grava a vista de novo, em vez de parar de gravar (provas da 1.16.3, D1)
    if (e.conflict && S === snap.state && itensGravados && snap.board.items === itensGravados && dadosDoQuadro(snap.board) === dadosGravados
      && await reconciliar(snap)) return;
    snap.conflict = !!e.conflict;
    if (S === snap.state) { st.textContent = e.conflict ? e.message : 'Erro ao salvar — tentando de novo'; st.classList.add('err'); }
    if (e.conflict) toast(e.message, 'grave');
    syncSaveError(); // aparece também na apresentação e no modo aula
    clearTimeout(retryTimer);
    if ([...failedSnaps.values()].some(f => !f.conflict)) retryTimer = setTimeout(retryFailed, 4000);
  } finally {
    saving = false;
  }
}

function syncSaveError() {
  const box = $('saveErr');
  box.hidden = failedSnaps.size === 0;
  box.textContent = [...failedSnaps.values()].some(f => f.conflict)
    ? 'Há conflito de edição. Abra o quadro e exporte sua edição como .lousa antes de recarregar.'
    : 'Não foi possível salvar: tentando de novo…';
}

async function doSave() {
  clearTimeout(saveTimer); saveTimer = 0; pendenteDesde = null;
  if (!S) return;
  if (saving) { savePending = true; return; }
  const previous = failedSnaps.get(S.id);
  const snap = snapshot();
  vistaPendente = false;   // a vista vai neste retrato
  // Preserva a condição de conflito, mesmo se o professor continuar escrevendo.
  snap.conflict = previous?.conflict;
  failedSnaps.set(snap.id, snap);
  if (!snap.conflict) await writeSnapshot(snap);
  if (savePending) { savePending = false; await doSave(); }
}

export async function flush() {
  if (editing) commitText();
  gravarNotaJa();
  if (saveTimer || savePending || vistaPendente) await doSave();
  while (saving) await new Promise(r => setTimeout(r, 50));
  if (failedSnaps.size) await retryFailed();
  return failedSnaps.size === 0;
}

// fecha o quadro: grava, atualiza a miniatura e desliga todos os timers (nada mais regrava este quadro)
export async function closeBoard() {
  if (!S) return true;
  stopPlotAnim(); spotOff(); encerrarCena();
  closeFloating(); closeCalc();
  protractor = null; esquadro = null; compassSt = null;   // ficavam no lugar do quadro anterior
  const ok = await flush();
  clearTimeout(thumbTimer); thumbTimer = 0;
  if (ok) await saveThumbNow();
  clearTimeout(saveTimer); saveTimer = 0;
  clearTimeout(viewChanged.t); clearTimeout(beautyTimer);
  pendingBeauty = []; beautyAnim = null; action = null; editing = null; sel = new Set();
  hidePop();
  S = null;
  return ok;
}

// gravação de emergência ao fechar a janela
const hasUnsavedChanges = () => failedSnaps.size > 0 || !!(S && (dirtyVer !== savedVer || saveTimer || saving));
function emergencySave() {
  const pending = new Map(failedSnaps);
  if (S && (dirtyVer !== savedVer || saveTimer || saving || vistaPendente)) pending.set(S.id, { ...snapshot(), conflict: failedSnaps.get(S.id)?.conflict });
  for (const snap of pending.values()) {
    if (saving || snap.conflict) continue;
    const body = JSON.stringify({ title: snap.board.title, board: snap.board, revision: snap.board._rev || 0 });
    try { fetch('/api/boards/' + snap.id, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...tokenHeader() }, body, keepalive: new TextEncoder().encode(body).length < 60000 }).catch(() => {}); } catch {}
  }
  return pending.size > 0;
}

// ================= vista (zoom/pan) =================
function zoomAt(sx, sy, z) {
  z = Math.max(0.1, Math.min(ZOOM_MAX, z));
  const w = toWorld(sx, sy);
  S.view.zoom = z;
  S.view.x = sx - w.x * z;
  S.view.y = sy - w.y * z;
  viewChanged();
}
function viewChanged() {
  updateZoomLabel();
  updatePageBar();
  if (editing) positionTextEditor();
  requestRender();
  // a vista (em que slide parou, quanto ampliou) não grava o quadro inteiro a cada troca: num deck de 200 slides com
  // escrita, alguns MB gravados a cada slide travavam a apresentação (aula de 03/11/2026, P64). Fica pendente e vai
  // junto da próxima gravação; sozinha, só depois de 10 s parada fora da apresentação, ao sair dela ou ao fechar
  vistaPendente = true;
  clearTimeout(viewChanged.t);
  if (present) return;
  const vid = S.id;
  viewChanged.t = setTimeout(() => { if (S?.id === vid && vistaPendente) scheduleSave(); }, 10000);
}
let vistaPendente = false;
function updateZoomLabel() { $('zLabel').textContent = Math.round(S.view.zoom * 100) + '%'; }

function fitView() {
  if (PG.isPages(S.board)) return goToPage(curPage(), present);
  const b = R.unionBox(S.items);
  if (!b) { S.view = { x: 0, y: 0, zoom: 1 }; viewChanged(); return; }
  const mx = 90, my = 90;
  const z = Math.max(0.1, Math.min(2, (W - mx * 2) / b.w, (H - my * 2) / b.h));
  S.view = { zoom: z, x: W / 2 - (b.x + b.w / 2) * z, y: H / 2 - (b.y + b.h / 2) * z };
  viewChanged();
}

function onWheel(e) {
  e.preventDefault();
  if (zoomLens?.modo === 'escolher') { if (!onWheel.t) mudarLupa(e.deltaY > 0 ? -1 : 1); clearTimeout(onWheel.t); onWheel.t = setTimeout(() => { onWheel.t = 0; }, 120); return; }
  if (action?.type === 'draw') return;
  const w = toWorld(e.clientX, e.clientY);
  if (esquadro && ESQ.dentro(esquadro, w.x, w.y, S.view.zoom) && !e.ctrlKey) {
    esquadro.angle += Math.sign(e.deltaY) * (e.shiftKey ? 15 : 1);
    if (e.shiftKey) esquadro.angle = Math.round(esquadro.angle / 15) * 15;
    requestRender(false);
    return;
  }
  if (protractor && onProtractor(w.x, w.y) && !e.ctrlKey) {
    protractor.angle += Math.sign(e.deltaY) * (e.shiftKey ? 15 : 1);
    if (e.shiftKey) protractor.angle = Math.round(protractor.angle / 15) * 15;
    requestRender(false);
    return;
  }
  if (ruler && onRuler(w.x, w.y) && !e.ctrlKey) {
    const stepA = e.shiftKey ? 15 : 1;
    ruler.angle += Math.sign(e.deltaY) * stepA;
    if (e.shiftKey) ruler.angle = Math.round(ruler.angle / 15) * 15;
    requestRender(false);
    return;
  }
  if (e.ctrlKey) {
    const f = Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0025));
    zoomAt(e.clientX, e.clientY, S.view.zoom * f);
  } else {
    const k = e.deltaMode ? 40 : 1;
    S.view.x -= (e.shiftKey ? e.deltaY : e.deltaX) * k;
    S.view.y -= (e.shiftKey ? 0 : e.deltaY) * k;
    viewChanged();
  }
}

// ================= entrada do ponteiro =================
function pt(e) {
  const w = toWorld(e.clientX, e.clientY);
  let p = 0.5;
  if (e.pointerType === 'pen' && e.pressure > 0) p = Math.min(1, Math.pow(e.pressure, cfg.tablet.gamma));
  return { x: w.x, y: w.y, p, sx: e.clientX, sy: e.clientY };
}

function touchIds() { return [...pointers].filter(([, v]) => v.type === 'touch').map(([k]) => k); }

function startGesture() {
  const ids = touchIds().slice(0, 2);
  const [a, b] = ids.map(i => pointers.get(i));
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const wm = toWorld(mid.x, mid.y);
  action = {
    type: 'gesture', ids,
    d0: Math.hypot(b.x - a.x, b.y - a.y) || 1,
    a0: Math.atan2(b.y - a.y, b.x - a.x),
    z0: S.view.zoom, wm,
    ruler: ruler && onRuler(wm.x, wm.y) ? { ...ruler } : null,
    m0: mid,
  };
}

function onDown(e) {
  if (!S) return;
  if (zoomLens?.modo === 'escolher' && e.button === 0) { hover = { x: e.clientX, y: e.clientY }; ampliarAqui(); return; }
  // "Mudar de lugar no quadro": vale só no mesmo quadro e por 60 s (revisão da 1.17.3-rc.1, achado 3)
  if (movendoMarcador && (movendoMarcador.quadro !== S.id || Date.now() > movendoMarcador.ate)) movendoMarcador = null;
  if (movendoMarcador && e.button === 0) { e.preventDefault(); soltarMarcadorAqui(e); return; }
  if (editing) { $('textEdit').blur(); }
  clearTimeout(beautyTimer);
  hidePop();
  try { ov.setPointerCapture(e.pointerId); } catch {}
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
  if (e.pointerType === 'pen') penSeen = true;

  // dois dedos: zoom/pan (ou girar a régua)
  if (e.pointerType === 'touch' && touchIds().length === 2) {
    if (action?.type === 'draw' && pointers.get(action.id)?.type === 'pen') { pointers.delete(e.pointerId); return; }  // palma: ignora
    if (action?.type === 'draw' || action?.type === 'shape' || action?.type === 'lasso') action = null;
    if (action?.type === 'erase') action = null;
    startGesture();
    requestRender();
    return;
  }
  if (action) return;
  if (e.pointerType === 'touch' && pointers.size > 1) return;

  const P = pt(e);
  hover = { x: e.clientX, y: e.clientY, pen: penCursorFor(e) };

  // botão lateral da caneta (Windows Ink: botão 2 / buttons & 2) e ponta-borracha (botão 5 / buttons & 32)
  const eraserBtn = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32));
  const barrel = e.pointerType === 'pen' && !eraserBtn && (e.button === 2 || (e.buttons & 2));
  const tt = cfg.tablet.touch;
  const touchPans = e.pointerType === 'touch' && (tt === 'pan' || (tt === 'auto' && penSeen));
  const pan = e.button === 1 || (e.button === 2 && !barrel) || spaceDown || touchPans || (barrel && cfg.tablet.barrel === 'pan')
    || (tool === 'hand' && !eraserBtn);   // ferramenta mão: arrasta a lousa com a caneta ou o botão esquerdo
  if (!pan) ultimoToque = { x: P.x, y: P.y };   // Ctrl+V cola aqui (P61 C)
  if (pan) {
    action = { type: 'pan', sx: e.clientX, sy: e.clientY, vx: S.view.x, vy: S.view.y, id: e.pointerId };
    setCursor('panning');
    return;
  }
  if (e.button !== 0 && e.pointerType === 'mouse') return;

  // régua: arrastar pelo corpo
  if (instrumentDown(e, P)) return;
  if (ruler && onRuler(P.x, P.y) && tool !== 'laser') {
    action = { type: 'ruler', id: e.pointerId, px: P.x, py: P.y, rx: ruler.x, ry: ruler.y };
    return;
  }

  // seleção existente: alça ou mover (F5: a travada não; tocar dentro dela avisa)
  const sb = selBox();
  if (sb && selTravada()) {
    const dentro = e.clientX >= sb.x && e.clientX <= sb.x + sb.w && e.clientY >= sb.y && e.clientY <= sb.y + sb.h;
    if (dentro && (tool === 'select' || tool === 'lasso')) { avisarTravado(); return; }
    if (tool !== 'select' && tool !== 'lasso') clearSel();
  } else if (sb) {
    const hx = sb.x + sb.w, hy = sb.y + sb.h;
    if (Math.hypot(e.clientX - (sb.x + sb.w / 2), e.clientY - (sb.y - 30)) < 14) {
      const b = R.unionBox(S.items.filter(i => sel.has(i.id))), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      action = { type: 'rotate', id: e.pointerId, cx, cy, a0: Math.atan2(P.y - cy, P.x - cx), ang: 0 };
      return;
    }
    const hitHandle = Math.hypot(e.clientX - hx, e.clientY - hy) < 22;
    const inside = e.clientX >= sb.x && e.clientX <= hx && e.clientY >= sb.y && e.clientY <= hy;
    if (hitHandle || (inside && (tool === 'select' || tool === 'lasso'))) {
      const b = R.unionBox(S.items.filter(i => sel.has(i.id)));
      action = {
        type: 'transform', id: e.pointerId, mode: hitHandle ? 'scale' : 'move',
        x0: P.x, y0: P.y, dx: 0, dy: 0, s: 1, ox: b.x, oy: b.y, bw: b.w, bh: b.h, moved: false,
      };
      setCursor(hitHandle ? 'resize' : 'move');
      return;
    }
    if (tool !== 'select' && tool !== 'lasso') clearSel();
  }

  // botão de borracha da caneta
  let t = eraserBtn ? 'eraser' : tool;
  if (barrel && ['eraser', 'lasso', 'select', 'laser'].includes(cfg.tablet.barrel)) t = cfg.tablet.barrel;

  if (isPen(t) || isHl(t)) {
    const c = cfg.tools[t];
    if (isPen(t)) cfg.lastPen = t;
    const stroke = {
      id: newId(), type: 'stroke', tool: isHl(t) ? 'highlighter' : 'pen',
      color: c.color, width: c.width / S.view.zoom, pr: !isHl(t) && e.pointerType === 'pen' && cfg.tablet.pressure,
      pts: [P.x, P.y, P.p],
    };
    if (c.arrow && isPen(t)) stroke.arrow = true;
    if (isHl(t) && opacidade(c.op) !== OPACIDADE_PADRAO) stroke.op = opacidade(c.op);   // intensidade do marca-texto (P64 f)
    if (isPen(t) && c.style && c.style !== 'normal') { stroke.style = c.style; stroke.pr = true; if (c.style === 'calligraphy' || c.style === 'marker') stroke.nib = c.nib ?? (c.style === 'marker' ? 30 : 45); }
    if (stroke.pr && cfg.tablet.taper) stroke.taper = true;
    if (cfg.tablet.beautify && isPen(t)) beautifyIfMovedOn(P.x, P.y);
    const stab = createStabilizer(cfg.tablet);
    const f0 = stab.push(e.clientX, e.clientY, P.p, e.timeStamp);
    if (f0) { const w0 = toWorld(f0.x, f0.y); stroke.pts = [w0.x, w0.y, f0.p]; }
    action = { type: 'draw', id: e.pointerId, stroke, snap: null, stab, raw: { type: e.pointerType, p: [e.pressure] } };
    if (ruler) {
      const { len, th } = rulerDims(), l = rulerLocal(P.x, P.y);
      const near = 48 / S.view.zoom;
      if (Math.abs(l.u) <= len / 2 + near && Math.abs(l.v) > th / 2 && Math.abs(l.v) < th / 2 + near) {
        action.snap = Math.sign(l.v) * (th / 2 + stroke.width / 2 + 1 / S.view.zoom);
        const q = rulerWorld(l.u, action.snap);
        stroke.pts = [q.x, q.y, P.p];
        stroke.pr = false;
      }
    }
    // esquadro: a caneta perto de um lado corre presa a ele, por fora
    const el = action.snap == null && esquadro && ESQ.ladoPerto(esquadro, P.x, P.y, S.view.zoom, stroke.width);
    if (el) {
      action.snap = 'esq'; action.esnap = el;
      const q = ESQ.prender(esquadro, el, P.x, P.y, S.view.zoom);
      stroke.pts = [q.x, q.y, P.p];
      stroke.pr = false;
    }
    // transferidor: a caneta perto do arco ou da base corre presa à borda, como na régua
    const pe = action.snap == null && protEdge(P.x, P.y, stroke.width);
    if (pe) {
      action.snap = 'prot'; action.psnap = pe;
      const q = protSnap(pe, P.x, P.y);
      stroke.pts = [q.x, q.y, P.p];
      stroke.pr = false;
    }
  } else if (t === 'numero') {
    carimbar(P);
  } else if (t === 'laser') {
    action = { type: 'laser', id: e.pointerId };
    laser.push({ x: P.x, y: P.y, t: performance.now(), brk: true });
  } else if (t === 'eraser') {
    action = { type: 'erase', id: e.pointerId, erased: new Set(), lx: P.x, ly: P.y };
    eraseAt(P.x, P.y);
  } else if (t === 'lasso') {
    action = { type: 'lasso', id: e.pointerId, poly: [P.x, P.y], sx: e.clientX, sy: e.clientY, shift: e.shiftKey };
  } else if (t === 'select') {
    const hit = topHit(P.x, P.y);
    if (hit) {
      const wasSel = sel.has(hit.id) && sel.size === 1;
      if (e.shiftKey) { const g = withGroups(new Set([hit.id])), on = !sel.has(hit.id); g.forEach(id => on ? sel.add(id) : sel.delete(id)); requestRender(false); return; }
      if (!sel.has(hit.id)) sel = withGroups(new Set([hit.id]));
      const b = R.unionBox(S.items.filter(i => sel.has(i.id)));
      action = { type: 'transform', id: e.pointerId, mode: 'move', x0: P.x, y0: P.y, dx: 0, dy: 0, s: 1, ox: b.x, oy: b.y, bw: b.w, bh: b.h, moved: false, editOnClick: wasSel && (hit.type === 'text' || hit.type === 'note') ? hit.id : null };
      setCursor('move');
    } else {
      if (!e.shiftKey) clearSel();
      action = { type: 'marquee', id: e.pointerId, x0: P.x, y0: P.y, x1: P.x, y1: P.y };
    }
    requestRender(false);
  } else if (t === 'text') {
    addText(P.x, P.y);
  } else if (t === 'compass') {
    compassDown(e, P);
  } else if (t === 'shape') {
    action = { type: 'shape', id: e.pointerId, x0: P.x, y0: P.y, item: null };
  }
  requestRender(false);
}

function onMove(e) {
  if (!S) return;
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
  if (action?.type === 'rotate' && e.pointerId === action.id) {
    const P = pt(e);
    let ang = Math.atan2(P.y - action.cy, P.x - action.cx) - action.a0;
    ang = giroPreso(ang, e.shiftKey ? (cfg.encaixe?.giro || 15) : cfg.encaixe?.giro);
    action.ang = ang;
    requestRender();
    return;
  }
  if (action && instrumentMove(e)) return;
  if (spot || zoomLens) requestRender(false);
  if (e.pointerType !== 'touch') {
    hover = { x: e.clientX, y: e.clientY, pen: penCursorFor(e) };
    if ((tool === 'eraser' || hover.pen) && !action) requestRender(false);
  }
  if (!action) { hoverCursor(e); return; }

  if (action.type === 'gesture') {
    const [a, b] = action.ids.map(i => pointers.get(i));
    if (!a || !b) return;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const d = Math.hypot(b.x - a.x, b.y - a.y), ang = Math.atan2(b.y - a.y, b.x - a.x);
    if (action.ruler) {
      ruler.angle = action.ruler.angle + (ang - action.a0) * 180 / Math.PI;
      const wm = toWorld(mid.x, mid.y), w0 = toWorld(action.m0.x, action.m0.y);
      ruler.x = action.ruler.x + wm.x - w0.x; ruler.y = action.ruler.y + wm.y - w0.y;
      requestRender(false);
    } else {
      const z = Math.max(0.1, Math.min(ZOOM_MAX, action.z0 * d / action.d0));
      S.view.zoom = z;
      S.view.x = mid.x - action.wm.x * z;
      S.view.y = mid.y - action.wm.y * z;
      viewChanged();
    }
    return;
  }
  if (e.pointerId !== action.id) return;
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  const list = evs.length ? evs : [e];

  switch (action.type) {
    case 'pan':
      S.view.x = action.vx + e.clientX - action.sx;
      S.view.y = action.vy + e.clientY - action.sy;
      viewChanged();
      break;
    case 'ruler': {
      const P = pt(e);
      ruler.x = action.rx + P.x - action.px; ruler.y = action.ry + P.y - action.py;
      // mantém a régua presa ao ponteiro mesmo com o mundo fixo
      action.px = P.x; action.py = P.y; action.rx = ruler.x; action.ry = ruler.y;
      requestRender(false);
      break;
    }
    case 'draw': {
      const s = action.stroke, minD = 0.6 / S.view.zoom;
      for (const ce of list) {
        if (action.raw.p.length < 64) action.raw.p.push(ce.pressure);
        const P = pt(ce);
        const f = action.stab.push(P.sx, P.sy, P.p, ce.timeStamp);
        if (!f) continue;
        let { x, y } = toWorld(f.x, f.y);
        if (action.psnap) { const q = protSnap(action.psnap, x, y); x = q.x; y = q.y; }
        else if (action.esnap) { const q = ESQ.prender(esquadro, action.esnap, x, y, S.view.zoom); x = q.x; y = q.y; }
        else if (action.snap != null) { const l = rulerLocal(x, y); const q = rulerWorld(l.u, action.snap); x = q.x; y = q.y; }
        const n = s.pts.length;
        if (Math.hypot(x - s.pts[n - 3], y - s.pts[n - 2]) < minD) continue;
        let pp = f.p;
        if (s.style === 'fountain') {
          // tinteiro: mais rápido = mais fino (velocidade em px de tela por ms)
          const v = action.lastT ? Math.hypot(f.x - action.lastF.x, f.y - action.lastF.y) / Math.max(1, ce.timeStamp - action.lastT) : 0;
          action.vel = (action.vel ?? v) * 0.7 + v * 0.3;
          pp = Math.max(0.12, Math.min(1, f.p * (1.35 - Math.min(1, action.vel * 0.55))));
        }
        action.lastT = ce.timeStamp; action.lastF = f;
        s.pts.push(x, y, pp);
      }
      // marca-texto com Shift: reto, do ponto de partida até onde a caneta está (P64 f)
      if (s.tool === 'highlighter' && e.shiftKey) action.reto = true;
      if (action.reto) s.pts = reto(s.pts);
      action.pred = null;
      // previsão só sem estabilizador (prever o ponto cru contra a tinta filtrada causaria saltos)
      if (action.snap == null && !cfg.tablet.stab && !cfg.tablet.lazy && e.pointerType !== 'mouse' && e.getPredictedEvents) {
        const last = s.pts[s.pts.length - 1];
        action.pred = e.getPredictedEvents().slice(0, 2).flatMap(pe => { const q = pt(pe); return [q.x, q.y, last]; });
      }
      if (cfg.inkShape && cfg.inkShapeModo === 'segurar' && action.snap == null && s.tool === 'pen' && !s.arrow) vigiaParada(action, e.clientX, e.clientY);
      requestRender(false);
      break;
    }
    case 'laser':
      for (const ce of list) { const P = pt(ce); laser.push({ x: P.x, y: P.y, t: performance.now() }); }
      requestRender(false);
      break;
    case 'erase':
      for (const ce of list) {
        const P = pt(ce);
        const d = Math.hypot(P.x - action.lx, P.y - action.ly), stepD = Math.max(6, eraserR() / 2) / S.view.zoom;
        const n = Math.max(1, Math.ceil(d / stepD));
        for (let i = 1; i <= n; i++) eraseAt(action.lx + (P.x - action.lx) * i / n, action.ly + (P.y - action.ly) * i / n);
        action.lx = P.x; action.ly = P.y;
      }
      requestRender(false); // o círculo da borracha acompanha a caneta (a região apagada vai por requestDirty)
      break;
    case 'lasso': {
      const P = pt(e);
      const q = action.poly, n = q.length;
      if (Math.hypot(P.x - q[n - 2], P.y - q[n - 1]) * S.view.zoom >= 3) q.push(P.x, P.y);
      requestRender(false);
      break;
    }
    case 'marquee': {
      const P = pt(e);
      action.x1 = P.x; action.y1 = P.y;
      requestRender(false);
      break;
    }
    case 'shape': {
      const P = pt(e);
      let x2 = P.x, y2 = P.y;
      const { x0, y0 } = action;
      if (e.shiftKey) {
        if (isLineKind(shapeKind)) {
          const a = Math.round(Math.atan2(y2 - y0, x2 - x0) / (Math.PI / 12)) * Math.PI / 12, r = Math.hypot(x2 - x0, y2 - y0);
          x2 = x0 + r * Math.cos(a); y2 = y0 + r * Math.sin(a);
        } else {
          const m = Math.max(Math.abs(x2 - x0), Math.abs(y2 - y0));
          x2 = x0 + Math.sign(x2 - x0 || 1) * m; y2 = y0 + Math.sign(y2 - y0 || 1) * m;
        }
      }
      const ink = currentInk();
      action.item = {
        id: newId(), type: 'shape', kind: shapeKind, x1: x0, y1: y0, x2, y2, color: ink.color, width: Math.max(2, ink.width) / S.view.zoom,
        fill: cfg.shapeFill && !isLineKind(shapeKind) ? lighten(ink.color) : null, ...KIND_OF[shapeKind],
      };
      requestRender(false);
      break;
    }
    case 'transform': {
      const P = pt(e);
      const z = S.view.zoom;
      if (action.mode === 'move') {
        action.dx = P.x - action.x0; action.dy = P.y - action.y0;
        const g = cfg.encaixe?.grade && (action.moved || Math.hypot(action.dx, action.dy) * z > 3) && grade(action.oy + action.dy);
        if (g) {   // o canto de cima à esquerda da seleção vai para a linha mais próxima (um toque não mexe em nada)
          action.dx = encaixar(action.ox + action.dx, g.passo, g.o.x) - action.ox;
          action.dy = encaixar(action.oy + action.dy, g.passo, g.o.y) - action.oy;
        }
      } else {
        const bw = Math.max(action.bw, 1e-6), bh = Math.max(action.bh, 1e-6);
        let s = Math.max(0.05, ((P.x - action.ox) * bw + (P.y - action.oy) * bh) / (bw * bw + bh * bh) || 1);
        const g = cfg.encaixe?.grade && (action.moved || Math.abs(s - 1) * Math.max(bw, bh) * z > 3) && grade(action.oy);
        if (g) s = action.bw >= action.bh ? escalaEncaixada(action.ox, action.bw, s, g.passo, g.o.x) : escalaEncaixada(action.oy, action.bh, s, g.passo, g.o.y);
        action.s = s;
      }
      if (Math.hypot(action.dx, action.dy) * z > 3 || action.s !== 1) action.moved = true;
      requestRender();
      break;
    }
  }
}

function hoverCursor(e) {
  if (spaceDown) return;
  if (zoomLens?.modo === 'escolher') return setCursor('none');
  const sb = selBox();
  if (sb && !selTravada()) {
    if (Math.hypot(e.clientX - sb.x - sb.w, e.clientY - sb.y - sb.h) < 22) return setCursor('resize');
    if ((tool === 'select' || tool === 'lasso') && e.clientX >= sb.x && e.clientX <= sb.x + sb.w && e.clientY >= sb.y && e.clientY <= sb.y + sb.h) return setCursor('move');
  }
  if (ruler) { const w = toWorld(e.clientX, e.clientY); if (onRuler(w.x, w.y)) return setCursor('move'); }
  setCursor(penCursorFor(e) && (isPen(tool) || isHl(tool)) ? 'none' : undefined);
}
// ponteiro desenhado (ponta, mira…) no lugar da cruz: sempre na caneta; no mouse, se a opção estiver ligada
function penCursorFor(e) { return e.pointerType === 'pen' || (e.pointerType === 'mouse' && cfg.tablet.mouseCursor !== false); }

function onUp(e) {
  pointers.delete(e.pointerId);
  if (!S || !action) return;
  if (action.type === 'gesture') {
    if (!action.ids.includes(e.pointerId)) return;
    action = null;
    requestRender();
    return;
  }
  if (e.pointerId !== action.id) return;
  const a = action;
  action = null;
  switch (a.type) {
    case 'pan': setCursor(); break;
    case 'rotate': if (a.ang) commit(S.items.map(i => sel.has(i.id) ? R.rotateItem(i, a.ang, a.cx, a.cy) : i)); else requestRender(); break;
    case 'compassR': case 'compassArc': case 'protractor': case 'curtain': case 'stripbox':
    case 'esquadro': case 'esquadroGiro': instrumentUp(a); break;
    case 'draw': {
      let s = a.stroke;
      penPress = pressureState(penPress, pressureKind(a.raw.type, a.raw.p));
      if (a.snap == null) {
        const fin = a.stab.end();
        if (fin) {
          const w = toWorld(fin.x, fin.y), n = s.pts.length;
          if (Math.hypot(w.x - s.pts[n - 3], w.y - s.pts[n - 2]) > 0.3 / S.view.zoom) s.pts.push(w.x, w.y, s.pts[n - 1]);
        }
        if (cfg.tablet.smoothUp && s.pts.length >= 12) s = { ...s, pts: smoothPts(s.pts, 1.6 / S.view.zoom, 2) };
      }
      if (a.reto) s = { ...s, pts: reto(s.pts) };
      clearTimeout(a.holdTimer);
      // ao soltar: todo traço vira forma; ao segurar: só o que ficou parado no fim
      if (cfg.inkShape && s.tool === 'pen' && a.snap == null && !s.arrow && (cfg.inkShapeModo !== 'segurar' || a.holdShape)) {
        const shp = R.recognizeShape(s, cfg.formaOpc);
        if (shp) s = shp;
      }
      commit([...S.items, s]);
      if (cfg.tablet.beautify && a.snap == null && canBeautify(s)) pendingBeauty.push(s.id);
      break;
    }
    case 'erase':
      if (a.erased.size || a.parts?.size) {
        commit(S.items.flatMap(i => {
          if (a.erased.has(i.id)) return [];
          const parts = a.parts?.get(i.id);
          if (!parts) return [i];
          return parts.map((pc, k) => { const n = { ...i, id: k ? newId() : i.id, pts: pc, arrow: i.arrow && endsAt(pc, i.pts) }; delete n.orig; return n; });
        }));
      } else {
        requestRender();
        // nada saiu e a borracha passou sobre uma página importada: o que se vê ali pode ser parte da imagem do
        // PDF/slide (retorno da aula de 04/11/2026). Uma vez por quadro aberto, para não incomodar
        if (a.sobrePagina && avisoBorracha !== S.id) {
          avisoBorracha = S.id;
          toast('A borracha apaga só o que foi escrito no Giz Livre. O que veio no PDF ou no slide faz parte da página importada e não sai; para trocar a página por uma limpa: menu da página (…) → Trocar a imagem da página.', 'comum');
        }
      }
      break;
    case 'lasso': {
      const p = a.poly;
      const small = Math.hypot(e.clientX - a.sx, e.clientY - a.sy) < 6 && p.length < 12;
      if (small) {
        const hit = topHit(p[0], p[1]);
        sel = hit ? withGroups(new Set([hit.id])) : new Set();
      } else {
        if (!a.shift) sel = new Set();
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
        const pb = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        for (const it of S.items) if (!it.locked && !it.travado && !oculto(it) && R.boxesTouch(R.bbox(it), pb) && R.inLasso(it, p)) sel.add(it.id);
        sel = withGroups(sel);
      }
      requestRender(false);
      break;
    }
    case 'marquee': {
      const box = { x: Math.min(a.x0, a.x1), y: Math.min(a.y0, a.y1), w: Math.abs(a.x1 - a.x0), h: Math.abs(a.y1 - a.y0) };
      if (box.w * S.view.zoom > 4 || box.h * S.view.zoom > 4)
        for (const it of S.items) {
          const b = R.bbox(it);
          if (!it.locked && !it.travado && !oculto(it) && b.x >= box.x && b.y >= box.y && b.x + b.w <= box.x + box.w && b.y + b.h <= box.y + box.h) sel.add(it.id);
        }
      sel = withGroups(sel);
      requestRender(false);
      break;
    }
    case 'shape':
      if (a.item && Math.hypot(a.item.x2 - a.item.x1, a.item.y2 - a.item.y1) * S.view.zoom > 4) {
        commit([...S.items, a.item]);
        // na apresentação não há barra de seleção: a forma continua ativa para a próxima seta
        if (!present) { sel = new Set([a.item.id]); setTool('select'); }
      } else requestRender(false);
      break;
    case 'transform':
      if (a.moved) {
        commit(S.items.map(i => sel.has(i.id) ? R.transformItem(i, a.dx, a.dy, a.s, a.ox, a.oy) : i));
      } else {
        if (a.editOnClick) startEdit(a.editOnClick);
        requestRender();
      }
      hoverCursor(e);
      break;
    default:
      requestRender(false);
  }
  if (pendingBeauty.length) { clearTimeout(beautyTimer); beautyTimer = setTimeout(runAutoBeauty, cfg.tablet.beautifyDelay || 700); }
}

// ================= embelezar escrita =================
function beautyPop(anchor) {
  const t = cfg.tablet, cur = t.beautify ? t.beautifyLevel : 'off';
  const opts = [['off', 'Desligado', 'escreve como está'], ['suave', 'Suave', 'endireita só um pouco'],
    ['moderado', 'Moderado', 'endireita e alinha as palavras'], ['forte', 'Forte', 'endireita, alinha e suaviza bastante']];
  showPop(anchor, `<h4>Embelezar ao escrever</h4><div class="menu beauty">${opts.map(([k, n, d]) =>
    `<button data-b="${k}" class="${k === cur ? 'on' : ''}"><b>${n}</b><small>${d}</small></button>`).join('')}</div>
    <h4>Aplicar depois de uma pausa de</h4><div class="seg">${[[400, '0,4 s'], [700, '0,7 s'], [1200, '1,2 s']].map(([v, n]) =>
      `<button data-d="${v}" class="${(t.beautifyDelay || 700) === v ? 'on' : ''}">${n}</button>`).join('')}</div>
    <small class="tb-note" style="display:block;margin-top:8px">Ao começar a próxima palavra, a anterior é ajustada na hora.<br>Para o que já está escrito: selecione com o laço e use ✦.</small>`, p => {
    p.querySelectorAll('[data-d]').forEach(x => x.onclick = () => {
      t.beautifyDelay = +x.dataset.d; saveCfg();
      p.querySelectorAll('[data-d]').forEach(y => y.classList.toggle('on', y === x));
    });
    p.querySelectorAll('[data-b]').forEach(x => x.onclick = () => {
      const k = x.dataset.b;
      t.beautify = k !== 'off';
      if (t.beautify) t.beautifyLevel = k;
      saveCfg(); syncToolbar(); hidePop();
      toast(t.beautify ? `Embelezar ao escrever: ${x.querySelector('b').textContent}` : 'Embelezar ao escrever: desligado');
    });
  });
}

// keep = true: o que não pôde ser embelezado ainda (pouco contexto) continua na fila para a próxima vez
function runAutoBeauty(keep = false) {
  if (!S || action || editing) { if (pendingBeauty.length) beautyTimer = setTimeout(runAutoBeauty, 600); return; }
  const ids = new Set(pendingBeauty);
  pendingBeauty = [];
  const items = S.items.filter(i => ids.has(i.id));
  if (!items.length) return;
  const done = applyBeauty(items, true, beautyContext(items));
  if (keep) pendingBeauty = items.filter(i => !done.has(i.id)).map(i => i.id);
}

function applyBeauty(items, animate, context = []) {
  const m = beautify(items, S.view.zoom, cfg.tablet.beautifyLevel || 'moderado', context);
  if (!m.size) return m;
  const before = new Map(items.map(i => [i.id, i]));
  commit(S.items.map(i => m.get(i.id) || i));
  if (animate) {
    // cada traço "desliza" do desenho original para o embelezado
    const from = new Map();
    for (const [id, n] of m) from.set(id, resampleN(before.get(id).pts, n.pts.length / 3));
    beautyAnim = { t0: performance.now(), from };
    requestRender();
  }
  return m;
}

// traços já embelezados perto dos novos: servem de referência e não se movem
function beautyContext(items) {
  const bs = items.map(i => ptsBox(i.pts));
  const x0 = Math.min(...bs.map(b => b.x0)), x1 = Math.max(...bs.map(b => b.x1));
  const y0 = Math.min(...bs.map(b => b.y0)), y1 = Math.max(...bs.map(b => b.y1));
  const h = Math.max(...bs.map(b => b.h)) || 1;
  const ids = new Set(items.map(i => i.id));
  return S.items.filter(i => i.orig && !ids.has(i.id) && canBeautify(i) && (() => {
    const b = ptsBox(i.pts);
    return b.x1 > x0 - 40 * h && b.x0 < x1 + 40 * h && b.y1 > y0 - h && b.y0 < y1 + h;
  })());
}

// começou a escrever longe da palavra pendente (próxima palavra ou outra linha): embeleza já, sem esperar a pausa
function beautifyIfMovedOn(wx, wy) {
  if (!pendingBeauty.length) return;
  const items = S.items.filter(i => pendingBeauty.includes(i.id));
  if (!items.length) { pendingBeauty = []; return; }
  const bs = items.map(i => ptsBox(i.pts));
  const x1 = Math.max(...bs.map(b => b.x1)), y0 = Math.min(...bs.map(b => b.y0)), y1 = Math.max(...bs.map(b => b.y1));
  const h = Math.max(4 / S.view.zoom, ...bs.map(b => b.h));
  // espaço maior que uma altura de letra = palavra nova (entre letras de forma o espaço é menor)
  if (wx > x1 + 1.0 * h || wy > y1 + 0.8 * h || wy < y0 - 1.5 * h) runAutoBeauty(true);
}

// forma da biblioteca: a borracha só apaga ao passar SOBRE o desenho dela (não em qualquer ponto do retângulo),
// para não levar junto a forma de fundo quando se apaga um traço escrito por cima. Foto e slide ficam protegidos.
const libMasks = new Map(); // lib → {w, h, a: alfa por pixel no tamanho natural}
function libMask(it) {
  const chave = it.lib + (it.semLegendas ? '/sem' : '');   // sem legendas: a borracha não "vê" os textos que sumiram
  if (libMasks.has(chave)) return libMasks.get(chave);
  const img = R.loadedImage(it);
  if (!img) return null;
  const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data, a = new Uint8Array(c.width * c.height);
  for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
  const m = { w: c.width, h: c.height, a };
  libMasks.set(chave, m);
  return m;
}
function hitLib(it, x, y, tol) {
  if (it.type !== 'image' || !it.lib || it.locked) return false;
  if (it.rot) { // desfaz o giro do ponto em torno do centro
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2, c = Math.cos(-it.rot), s = Math.sin(-it.rot);
    [x, y] = [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
  }
  if (x < it.x - tol || x > it.x + it.w + tol || y < it.y - tol || y > it.y + it.h + tol) return false;
  const m = libMask(it);
  if (!m) return true; // imagem ainda carregando: vale o retângulo
  const kx = m.w / it.w, ky = m.h / it.h, r = Math.max(1, Math.round(tol * kx * 0.6));
  const u0 = Math.round((x - it.x) * kx), v0 = Math.round((y - it.y) * ky);
  for (let v = v0 - r; v <= v0 + r; v += Math.max(1, r >> 1))
    for (let u = u0 - r; u <= u0 + r; u += Math.max(1, r >> 1))
      if (u >= 0 && v >= 0 && u < m.w && v < m.h && m.a[v * m.w + u] > 40) return true;
  return false;
}

// raio da borracha em px de tela (ajustável no menu da borracha)
const ERASER_SIZES = [['P', 6], ['M', 12], ['G', 28], ['GG', 60]];
let avisoBorracha = null;   // quadro em que o aviso "a borracha não tira o que veio na página importada" já apareceu
function eraserR() { return Math.max(3, Math.min(120, +cfg.eraserSize || 12)); }

function eraseAt(x, y) {
  const tol = eraserR() / S.view.zoom;
  // passou sobre uma página importada (PDF/slide): se não apagar nada, avisa por que (ao soltar)
  if (!action.sobrePagina && S.items.some(it => it.type === 'image' && it.locked && x >= it.x && y >= it.y && x <= it.x + it.w && y <= it.y + it.h)) action.sobrePagina = true;
  if (cfg.eraserMode === 'partial') {
    // corta só os pontos dentro do círculo da borracha; o resto vira pedaços
    action.parts = action.parts || new Map();
    for (const it of S.items) {
      if (it.type !== 'stroke' || action.erased.has(it.id) || oculto(it) || it.travado) continue;
      if (action.parts.has(it.id)) {
        const b = R.bbox(it);
        if (x < b.x - tol || x > b.x + b.w + tol || y < b.y - tol || y > b.y + b.h + tol) continue;
      } else if (!R.hitItem(it, x, y, tol, true)) continue;
      const pieces = action.parts.get(it.id) || [it.pts];
      const r2 = (tol + it.width / 2) ** 2, out = [];
      let changed = false;
      for (const pc of pieces) {
        let run = [];
        for (let i = 0; i < pc.length; i += 3) {
          if ((pc[i] - x) ** 2 + (pc[i + 1] - y) ** 2 <= r2) { changed = true; if (run.length >= 6) out.push(run); run = []; }
          else run.push(pc[i], pc[i + 1], pc[i + 2]);
        }
        if (run.length >= 6) out.push(run);
      }
      if (changed) { action.parts.set(it.id, out); requestDirty(R.bbox(it)); } // o afinamento das pontas muda o pedaço inteiro
    }
    for (const it of S.items) if ((it.type === 'shape' && R.hitItem(it, x, y, tol, true) || hitLib(it, x, y, tol)) && !action.erased.has(it.id) && !oculto(it) && !it.travado) { action.erased.add(it.id); requestDirty(R.bbox(it)); }
    return;
  }
  for (const it of S.items) {
    if (action.erased.has(it.id) || oculto(it) || it.travado) continue;
    if ((it.type === 'stroke' || it.type === 'shape') && R.hitItem(it, x, y, tol, true) || hitLib(it, x, y, tol)) { action.erased.add(it.id); requestDirty(R.bbox(it)); }
  }
}

function topHit(x, y) {
  const tol = 6 / S.view.zoom;
  for (let i = S.items.length - 1; i >= 0; i--) if (!S.items[i].locked && !oculto(S.items[i]) && R.hitItem(S.items[i], x, y, tol)) return S.items[i];
  return null;
}

function onDblClick(e) {
  if (!(tool === 'select' || tool === 'lasso' || tool === 'text')) return;
  const w = toWorld(e.clientX, e.clientY);
  const hit = topHit(w.x, w.y);
  if (hit && (hit.type === 'text' || hit.type === 'note')) startEdit(hit.id);
  else if (hit?.latex) formulaDialog(hit);
}

// ================= seleção =================
function clearSel() { if (sel.size) { sel = new Set(); requestRender(false); } }

function selAction(k, btn) {
  const ids = sel;
  if (k === 'delete') tirarSelecao();
  else if (k === 'travar') alternarCadeado();
  else if (k === 'esconder') {
    const n = ids.size; commit(esconder(S.items, ids)); sel = new Set();
    toast(`${n === 1 ? 'Escondido' : n + ' itens escondidos'} até a aula: o botão Revelar mostra um de cada vez (R na apresentação)`);
  }
  else if (k === 'duplicate') duplicateSel();
  else if (k === 'group') groupSel();
  else if (k === 'ungroup') ungroupSel();
  else if (k === 'copy') { copySel(); toast('Copiado'); }
  else if (k === 'front') commit([...S.items.filter(i => !ids.has(i.id)), ...S.items.filter(i => ids.has(i.id))]);
  else if (k === 'back') commit([...S.items.filter(i => ids.has(i.id)), ...S.items.filter(i => !ids.has(i.id))]);
  else if (k === 'edit') { const it = byId([...sel][0]); if (it?.latex) formulaDialog(it); else startEdit(it.id); }
  else if (k === 'ocr') inkToText([...ids]);
  else if (k === 'legendas') alternaLegendas(ids);
  else if (k === 'font') fontPop(btn);
  else if (k === 'numero') numeroPop(btn, true);
  else if (k === 'encaixe') encaixePop(btn);
  else if (k === 'png') selImagemPop(btn);
  else if (k === 'menor' || k === 'maior') mudaTamanho(k === 'maior');
  else if (k === 'beautify') { if (!applyBeauty(S.items.filter(i => ids.has(i.id)), true).size) toast('Nada para embelezar: selecione linhas escritas à mão'); }
  else if (k === 'original') commit(S.items.flatMap(i => !ids.has(i.id) ? [i] : i.ink ? i.ink : [restoreOriginal(i)]));
  else if (k === 'color') {
    const notes = [...ids].every(id => byId(id)?.type === 'note');
    const pal = notes ? NOTE_COLORS : PALETTE;
    showPop(btn, `<div class="swatches" style="grid-template-columns:repeat(${notes ? 6 : 8},26px)">${pal.map(c => `<button class="sw" data-c="${c}" style="background:${c}" title="${corNome(c)}" aria-label="${corNome(c)}"></button>`).join('')}</div>`, p => {
      p.querySelectorAll('[data-c]').forEach(x => x.onclick = () => {
        const c = x.dataset.c;
        commit(S.items.map(i => {
          if (!ids.has(i.id)) return i;
          if (i.type === 'image') return i.lib ? recolorLib(i, c) : i;
          if (i.type === 'note') return notes ? { ...i, color: c } : i;
          const n = { ...i, color: c };
          if (i.type === 'shape' && i.fill) n.fill = lighten(c);
          return n;
        }));
        hidePop();
      });
    }, 'above');
  }
}

// grupos: itens com o mesmo `grp` são selecionados, movidos e girados juntos
function withGroups(set) {
  const g = new Set();
  for (const id of set) { const it = byId(id); if (it?.grp) g.add(it.grp); }
  if (!g.size) return set;
  const out = new Set(set);
  for (const it of S.items) if (it.grp && g.has(it.grp)) out.add(it.id);
  return out;
}
function groupSel() {
  if (sel.size < 2) return toast('Selecione dois ou mais elementos para agrupar');
  const grp = newId();
  commit(S.items.map(i => sel.has(i.id) ? { ...i, grp } : i));
  toast('Agrupado. Ctrl+Shift+G desagrupa.');
}
function ungroupSel() {
  if (![...sel].some(id => byId(id)?.grp)) return toast('A seleção não tem grupo');
  commit(S.items.map(i => sel.has(i.id) && i.grp ? (({ grp, ...r }) => r)(i) : i));
  toast('Desagrupado');
}
// cópias ganham grupos novos (a cópia não fica presa ao grupo original)
function regroup(items) {
  const m = new Map();
  return items.map(i => i.grp ? { ...i, grp: m.get(i.grp) || (m.set(i.grp, newId()), m.get(i.grp)) } : i);
}

function copySel() {
  clipboard = S.items.filter(i => sel.has(i.id)).map(i => structuredClone(i));
}
function freshIds(it) {
  const n = { ...it, id: newId() };
  if (it.ink) n.ink = it.ink.map(k => ({ ...k, id: newId() }));
  return n;
}
function pasteItems(items, offset = 24) {
  const d = offset / S.view.zoom;
  const fresh = regroup(items.map(i => freshIds(R.transformItem(i, d, d)))).map(i => i.travado ? (({ travado: _, ...r }) => r)(i) : i);
  commit([...S.items, ...fresh]);
  sel = new Set(fresh.map(i => i.id));
  if (tool !== 'lasso') setTool('select');
  requestRender();
}
function duplicateSel() {
  if (!sel.size) return;
  pasteItems(S.items.filter(i => sel.has(i.id)));
}

// ================= texto e notas =================
function addText(x, y) {
  const it = { id: newId(), type: 'text', x, y: y - 14 / S.view.zoom, w: 40 / S.view.zoom, text: '', color: textColor(), size: 28 / S.view.zoom };
  S.items = [...S.items, it];
  startEdit(it.id, true);
}

function addNote(color) {
  const z = S.view.zoom, c = toWorld(W / 2, H / 2), sz = 220 / z;
  const off = (S.items.filter(i => i.type === 'note').length % 6) * 18 / z;
  // letra de tamanho fixo e legível (como a caixa de texto); o automático "o maior que cabe" fica como opção no menu Texto
  const it = { id: newId(), type: 'note', x: c.x - sz / 2 + off, y: c.y - sz / 2 + off, w: sz, h: sz, text: '', color, fs: NOTA_FS / z };
  commit([...S.items, it]);
  sel = new Set([it.id]);
  startEdit(it.id);
}

function startEdit(id, isNew = false) {
  if (editing && editing.id !== id) commitText();
  const it = byId(id);
  if (!it) return;
  editing = { id, isNew, before: it.text };
  const te = $('textEdit');
  te.value = it.text;
  te.className = it.type === 'note' ? 'note' : '';
  te.hidden = false;
  positionTextEditor();
  requestRender();
  setTimeout(() => { te.focus(); te.setSelectionRange(te.value.length, te.value.length); });
}

function positionTextEditor() {
  const it = byId(editing.id);
  if (!it) return;
  const te = $('textEdit'), z = S.view.zoom, a = toScreen(it.x, it.y);
  if (it.type === 'note') {
    const pad = it.w * 0.08 * z;
    te.style.left = a.x + pad + 'px'; te.style.top = a.y + pad + 'px';
    te.style.width = it.w * z - pad * 2 + 'px'; te.style.height = it.h * z - pad * 2 + 'px';
    te.style.fontSize = R.noteFontSize({ ...it, text: te.value || 'x' }) * z + 'px';
    te.style.color = '#252423';
    te.style.fontFamily = R.fontOf(it);
  } else {
    te.style.left = a.x - 2 + 'px'; te.style.top = a.y - 2 + 'px';
    te.style.fontSize = it.size * z + 'px';
    te.style.fontFamily = R.fontOf(it);
    te.style.color = te.style.caretColor = inkShown(it.color);
    sizeTextEditor();
  }
  te.style.fontWeight = it.b ? 'bold' : ''; te.style.fontStyle = it.i ? 'italic' : '';
  te.style.textAlign = it.al && it.al !== 'justify' ? it.al : it.al === 'justify' ? 'justify' : '';
}

function sizeTextEditor() {
  const it = editing && byId(editing.id);
  if (!it) return;
  const te = $('textEdit'), z = S.view.zoom;
  if (it.type === 'note') {
    te.style.fontSize = R.noteFontSize({ ...it, text: te.value || 'x' }) * z + 'px';
    if (it.fs) {   // com tamanho escolhido, a caixa acompanha o texto para baixo enquanto se escreve
      const pad = it.w * 0.08 * z;
      te.style.height = R.noteHeightFor({ ...it, text: te.value }) * z - pad * 2 + 'px';
    }
    return;
  }
  const meas = document.createElement('canvas').getContext('2d');
  meas.font = `${R.estiloDe(it)}${it.size * z}px ${R.fontOf(it)}`;
  const lines = te.value.split('\n');
  const w = Math.max(40, ...lines.map(l => meas.measureText(l).width)) + 24;
  te.style.width = Math.min(w, W - parseFloat(te.style.left) - 10) + 'px';
  te.style.height = 'auto';
  te.style.height = te.scrollHeight + 'px';
}

function commitText() {
  if (!editing) return;
  const { id, isNew, before } = editing;
  editing = null;
  const te = $('textEdit');
  te.hidden = true;
  const it = byId(id);
  if (!it) return requestRender();
  const text = te.value.replace(/\s+$/, '');
  if (it.type === 'text') {
    const others = S.items.filter(i => i.id !== id);
    if (!text.trim()) {
      if (isNew) { S.items = others; requestRender(); }
      else { commit(others); }
      return;
    }
    const meas = document.createElement('canvas').getContext('2d');
    meas.font = `${R.estiloDe(it)}${it.size}px ${R.fontOf(it)}`;
    const w = Math.max(...text.split('\n').map(l => meas.measureText(l).width)) + 2;
    const n = { ...it, text, w };
    const base = isNew ? others : S.items;
    if (isNew) { S.items = others; commit([...others, n]); }
    else if (text !== before) commit(base.map(i => i.id === id ? n : i));
    else requestRender();
  } else {
    const n = R.noteFitted({ ...it, text });
    if (text !== before || n.h !== it.h) commit(S.items.map(i => i.id === id ? n : i));
    else requestRender();
  }
}

// ================= imagens e colar =================
// rascunho: as imagens entram na camada do rascunho, mesmo com "Escrever" desligado (P64 h)
async function insertFiles(files, at, rascunho = false, canto = false) {
  const target = S;
  if (!target) return;
  let pos = at || toWorld(W / 2, H / 2);
  const added = [];
  for (const f of files) {
    try {
      const im = await readImageFile(f);
      if (S !== target) return toast('Importação cancelada: o quadro foi fechado.', 'comum');
      const z = S.view.zoom;
      const k = Math.min(1 / z, (W * 0.6) / z / im.w, (H * 0.6) / z / im.h);
      const w = im.w * k, h = im.h * k;
      let src = im.src;
      try { src = await uploadAsset(im.src); } catch (e) { console.warn('Imagem guardada dentro do quadro (o envio para a pasta de imagens falhou):', e); }
      if (S !== target) return toast('Importação cancelada: o quadro foi fechado.', 'comum');
      // canto: o ponto é o canto de cima, à esquerda (colar onde a caneta tocou); senão, o centro da imagem
      added.push({ id: newId(), type: 'image', x: canto ? pos.x : pos.x - w / 2, y: canto ? pos.y : pos.y - h / 2, w, h, src, ...(rascunho ? { camada: 'rascunho' } : {}) });
      pos = { x: pos.x + 30 / z, y: pos.y + 30 / z };
    } catch (e) { toast(e.message); }
  }
  if (!added.length) return;
  if (rascunho && S.board.rascunhoOculto) S.board.rascunhoOculto = false;   // pôr no rascunho escondido confunde
  commit([...S.items, ...added]);
  sel = new Set(added.map(i => i.id));
  setTool('select');
}

async function onPaste(e) {
  if (!isOpen() || editing || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  // imagem e texto colados vão para onde a caneta tocou por último, se o ponto ainda está na tela (P61 C)
  const toque = cfg.colarCentro ? null : pontoDeColar(ultimoToque, S.view, W, H);
  if (files.length) { e.preventDefault(); return insertFiles(files, toque, false, !!toque); }
  const txt = e.clipboardData?.getData('text/plain');
  if (clipboard?.length && !txt) { e.preventDefault(); return pasteItems(clipboard); }
  if (txt) { e.preventDefault(); textoNoCentro(txt, toque); }
}
// texto no meio da tela, selecionado para mover (colar texto, resultado da calculadora)
function textoNoCentro(txt, at = null) {
  const c = at || toWorld(W / 2, H / 2), z = S.view.zoom;
  const it = { id: newId(), type: 'text', x: c.x, y: c.y, w: 10, text: txt, color: textColor(), size: 24 / z };
  const meas = document.createElement('canvas').getContext('2d');
  meas.font = `${it.size}px "Segoe UI", sans-serif`;
  it.w = Math.max(...txt.split('\n').map(l => meas.measureText(l).width)) + 2;
  commit([...S.items, it]);
  sel = new Set([it.id]);
  setTool('select');
}

// ================= teclado =================
function onKey(e) {
  if (!isOpen()) return;
  if (e.key === 'F1') { e.preventDefault(); if (ajudaAberta()) fecharAjuda(); else abreAjuda(); return; }
  if (e.key === 'Escape' && (tourEmAndamento() || ajudaAberta())) { e.preventDefault(); encerrarTour(); fecharAjuda(); return; }
  if (e.key === 'Escape' && movendoMarcador) { e.preventDefault(); movendoMarcador = null; toast('Mudança de lugar cancelada', 'comum'); return; }
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || document.querySelector('dialog[open]')) return;
  const k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
  // painel "Variar" da função aberto: Espaço anima/pausa e Enter fixa a curva do instante
  if (plotAnim && !ctrl && (e.code === 'Space' || e.key === 'Enter')) {
    e.preventDefault(); if (e.repeat) return;
    if (e.code === 'Space') plotAnim.alterna(); else plotAnim.fixa();
    return;
  }
  if (e.code === 'Space') { if (!spaceDown) { spaceDown = true; setCursor(); } e.preventDefault(); return; }
  if (e.key === '/' && !ctrl) { e.preventDefault(); buscaRapida(); return; }
  if (ctrl && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
  else if (ctrl && k === 'c') { if (sel.size) { copySel(); navigator.clipboard?.writeText?.('').catch(() => {}); } }
  else if (ctrl && k === 'x') { if (sel.size) { copySel(); tirarSelecao(); } }
  else if (ctrl && k === 'd') { e.preventDefault(); duplicateSel(); }
  else if (ctrl && k === 'g') { e.preventDefault(); if (e.shiftKey) ungroupSel(); else groupSel(); }
  else if (ctrl && k === 'a') { e.preventDefault(); sel = new Set(S.items.filter(i => !i.locked && !oculto(i)).map(i => i.id)); setTool('select'); }
  else if (ctrl && k === '0') { e.preventDefault(); fitView(); }
  else if (ctrl && k === 'm') { e.preventDefault(); abrirMarcar(present ? $('ppMarcar') : $('tMarcar')); }   // marcar este ponto (P65)
  else if (ctrl && (k === '=' || k === '+')) { e.preventDefault(); zoomAt(W / 2, H / 2, S.view.zoom * 1.25); }
  else if (ctrl && k === '-') { e.preventDefault(); zoomAt(W / 2, H / 2, S.view.zoom / 1.25); }
  else if (ctrl && k === 's') { e.preventDefault(); doSave(); }
  else if (ctrl) return;
  else if (e.key === 'Delete' || e.key === 'Backspace') {
    if (sel.size) tirarSelecao();
    else if (e.key === 'Backspace') {   // sem seleção: apaga o último item desenhado (o mais recente que dá para mexer)
      const ult = S.items.findLast(i => !i.locked && !i.travado && !oculto(i));
      if (ult) { commit(S.items.filter(i => i !== ult)); avisoAcao('Último item apagado', { label: 'Desfazer', fn: undo }); }
    }
    else clearBoard();   // Del sem seleção: "Limpar o quadro", sempre com a pergunta antes
  }
  // passador de slides: o botão de iniciar manda F5 ou Shift+F5 (sem isto, o navegador recarregaria a página)
  else if (e.key === 'F5') { e.preventDefault(); if (!present) setPresent(true); }
  // botão de tela preta do passador (B ou ponto); a mesma tecla, Esc ou um toque voltam
  else if (k === 'b' || e.key === '.') { e.preventDefault(); telaPreta(); }
  else if (present && k === 'n') addBlankAfter();
  else if (e.key === 'Escape') { if (present) { if (!fecharCamadaDeCima()) setPresent(false); } else if (zoomLens) fecharCamadaDeCima(); else { clearSel(); hidePop(); } }
  else if (e.key === 'Tab') { e.preventDefault(); if (present) ocultarBarraApres(!cfg.barraApresOculta); else setClean(!document.getElementById('board').classList.contains('clean')); }
  else if (PG.isPages(S.board) && ['PageDown', 'ArrowRight', 'ArrowDown'].includes(e.key) && (present || e.key === 'PageDown') && !sel.size) { e.preventDefault(); goToPage(curPage() + 1, present); }
  else if (PG.isPages(S.board) && ['PageUp', 'ArrowLeft', 'ArrowUp'].includes(e.key) && (present || e.key === 'PageUp') && !sel.size) { e.preventDefault(); goToPage(curPage() - 1, present); }
  // A3 (P68 item 3): Home e End vão à primeira e à última página de uma vez
  else if (PG.isPages(S.board) && (e.key === 'Home' || e.key === 'End') && !sel.size) { e.preventDefault(); goToPage(e.key === 'Home' ? 0 : S.board.layout.count - 1, present); }
  // quadro infinito: avançar e voltar do passador (PageDown/PageUp; setas na apresentação) descem e sobem uma tela
  else if (!PG.isPages(S.board) && !sel.size && (['PageDown', 'PageUp'].includes(e.key) ||
      (present && ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(e.key)))) {
    e.preventDefault();
    const desce = ['PageDown', 'ArrowRight', 'ArrowDown'].includes(e.key);
    S.view.y += (desce ? -1 : 1) * 0.85 * H;
    viewChanged();
  }
  // setas sem seleção: deslocam a lousa (Shift = passo maior); no modo apresentação continuam passando a página
  else if (!present && !sel.size && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    const passo = passoDaSeta(W, H, S.view.zoom, e.shiftKey);
    S.view.x += e.key === 'ArrowLeft' ? passo : e.key === 'ArrowRight' ? -passo : 0;
    S.view.y += e.key === 'ArrowUp' ? passo : e.key === 'ArrowDown' ? -passo : 0;
    viewChanged();
  }
  else if (e.key === 'Enter' && sel.size === 1) { const it = byId([...sel][0]); if (it && (it.type === 'text' || it.type === 'note')) { e.preventDefault(); startEdit(it.id); } }
  else if (e.key === 'F11') { e.preventDefault(); toggleFullscreen(); }
  else if (k === 'p') setTool(isPen(tool) ? tool : (cfg.lastPen || 'pen0'));
  else if (k >= '1' && k <= '8' && +k <= (cfg.nPens || 4)) setTool('pen' + (+k - 1));
  else if (k === 'h') setTool('highlighter');
  else if (k === 'e') setTool('eraser');
  else if (k === 'l') setTool('lasso');
  else if (k === 'v') setTool('select');
  else if (k === 't') setTool('text');
  else if (present && k === 'r') revelar();   // na apresentação, R revela o próximo escondido (fora dela, a régua)
  else if (k === 'r') toggleRuler();
  else if (k === 'k') setTool('laser');
  else if (k === 'u') { if (tool === 'numero') numeroPop($('tTools')); else setTool('numero'); }   // F1: Números; U de novo abre o estilo
  else if (k === 'm') setTool('hand');
  else if (k === 'z') toggleZoomLens();
  else if (k === 'f') enquadrarSlide();
  else if (zoomLens && ['+', '=', '-', '_'].includes(e.key)) mudarLupa(e.key === '-' || e.key === '_' ? -1 : 1);
  else if (e.key === '[' || e.key === ']') stepWidth(e.key === ']' ? 1 : -1);
}

// ================= menu / exportação =================
// barras, barra do professor, painel da lupa, cronômetro e relógio de volta às posições de fábrica
function layoutPadrao() {
  resetBars();
  cfg.teachSide = 'dir'; cfg.barNomes = 'auto'; saveCfg(); nomesAplicados = null;
  for (const k of ['lousa.stripPos', 'lousa.timerPos', 'lousa.clockPos']) try { localStorage.removeItem(k); } catch {}
  const st = $('strip'); st.style.top = ''; st.style.bottom = '';
  for (const el of document.querySelectorAll('.timerbox')) { el.style.left = el.style.top = el.style.right = el.style.bottom = ''; }
  buildTeachBar(); placeBars();
  toast('Layout padrão: barras e painéis de volta ao lugar de fábrica');
}

function openMenu(anchor) {
  showPop(anchor, `<div class="menu">
      <button data-a="bg">${ICON.paper} Folha e fundo</button>
      ${PG.isPages(S.board) ? `<button data-a="pages">${ICON.gallery} Páginas…</button>` : `<button data-a="toA4">${ICON.slides} Transformar em caderno A4</button>`}
      <button data-a="slides">${ICON.slides} Inserir PDF, apresentação ou imagens…</button>
      <button data-a="present">${ICON.present} Apresentar (tela cheia)</button>
      <hr>
      <button data-a="pdf">${ICON.pdf} Exportar PDF</button>
      <button data-a="print">${ICON.print} Imprimir</button>
      <button data-a="png">${ICON.image} Exportar imagem (PNG)</button>
      <hr>
      <button data-a="pngT">${ICON.image} Exportar imagem sem fundo</button>
      <button data-a="lousa">${ICON.download} Exportar arquivo .lousa</button>
      <hr>
      <button data-a="tablet">${ICON.pen} Caneta e escrita</button>
      <button data-a="avisoZ">${ICON.undo} Avisos de desfazer e apagar: ${AVISO_DESFAZER.find(([k]) => k === (cfg.avisoDesfazer || 'off'))[1].replace(/ \(.*/, '').toLowerCase()}…</button>
      <button data-a="ritmo">${ICON.clock} Tempo dos avisos: ${RITMO_AVISOS.find(([k]) => k === ritmoAvisos())[1].replace(/ \(.*/, '').toLowerCase()}…</button>
      <button data-a="bars">${ICON.restore} Voltar ao layout padrão (barras e painéis)</button>
      <button data-a="disc">${ICON.shapes} Áreas das formas…</button>
      <button data-a="agentes">${ICON.sparkle} Agentes de IA (experimental)…</button>
      <button data-a="ajuda">${ICON.help} Ajuda (F1)</button>
      <button data-a="keys">${ICON.keyboard} Atalhos de teclado</button>
      <button data-a="about">${ICON.ok} Sobre o Giz Livre</button>
      <hr>
      <button data-a="clear" class="danger">${ICON.trash} Limpar o quadro…</button>
    </div>`, p => {
    p.querySelector('[data-a="bg"]').onclick = () => { hidePop(); bgPop(anchor); };
    p.querySelector('[data-a="png"]').onclick = () => { hidePop(); exportPng(); };
    p.querySelector('[data-a="pdf"]').onclick = () => { hidePop(); exportPdfFile(); };
    p.querySelector('[data-a="print"]').onclick = () => { hidePop(); printNow(); };
    p.querySelector('[data-a="slides"]').onclick = () => { hidePop(); $('slideFile').click(); };
    p.querySelector('[data-a="present"]').onclick = () => { hidePop(); setPresent(true); };
    p.querySelector('[data-a="pages"]')?.addEventListener('click', () => { hidePop(); togglePagesPanel(true); });
    p.querySelector('[data-a="toA4"]')?.addEventListener('click', () => { hidePop(); convertToA4(); });
    p.querySelector('[data-a="clear"]').onclick = () => { hidePop(); clearBoard(); };
    p.querySelector('[data-a="pngT"]').onclick = () => { hidePop(); exportPng(true); };
    p.querySelector('[data-a="lousa"]').onclick = () => { hidePop(); exportLousa(); };
    p.querySelector('[data-a="ajuda"]').onclick = () => { hidePop(); abreAjuda(); };
    p.querySelector('[data-a="keys"]').onclick = () => { hidePop(); showKeys(); };
    p.querySelector('[data-a="disc"]').onclick = () => { hidePop(); escolherDisciplinas(); };
    p.querySelector('[data-a="agentes"]').onclick = () => { hidePop(); painelAgentes(wfetch, toast); };
    p.querySelector('[data-a="about"]').onclick = () => { hidePop(); aboutBox(VERSION, flush, S?.id); };
    p.querySelector('[data-a="tablet"]').onclick = () => { hidePop(); openTabletSettings(cfg.tablet, saveCfg, () => penPress); };
    p.querySelector('[data-a="bars"]').onclick = () => { hidePop(); layoutPadrao(); };
    p.querySelector('[data-a="avisoZ"]').onclick = () => { hidePop(); avisoDesfazerPop(anchor); };
    p.querySelector('[data-a="ritmo"]').onclick = () => { hidePop(); ritmoAvisosPop(anchor); };
  });
}

// os textos "Desfeito" (Ctrl+Z) e "Último item apagado" (Backspace): três níveis, desligados de fábrica (vale também na apresentação)
function avisoDesfazerPop(anchor) {
  const atual = cfg.avisoDesfazer || 'off';
  showPop(anchor, `<h4>Avisos de desfazer e apagar</h4><small class="tb-note">"Desfeito" (Ctrl+Z) e "Último item apagado" (Backspace)</small><div class="seg seg-col">${AVISO_DESFAZER.map(([k, n]) => `<button data-av="${k}" class="${k === atual ? 'on' : ''}">${n}</button>`).join('')}</div>
    <small class="tb-note">Desfazer e apagar funcionam do mesmo jeito; muda só o texto na tela.</small>`, p => {
    p.querySelectorAll('[data-av]').forEach(x => x.onclick = () => { cfg.avisoDesfazer = x.dataset.av; saveCfg(); hidePop(); toast(x.dataset.av === 'off' ? 'Avisos de desfazer e apagar: desligados' : 'Avisos de desfazer e apagar: ligados', 'comum'); });
  });
}

function ritmoAvisosPop(anchor) {
  const atual = ritmoAvisos();
  showPop(anchor, `<h4>Tempo dos avisos</h4><small class="tb-note">Quanto tempo as mensagens ficam na tela. Erros e avisos que pedem ação ficam até você tocar.</small><div class="seg seg-col">${RITMO_AVISOS.map(([k, n]) => `<button data-rv="${k}" class="${k === atual ? 'on' : ''}">${n}</button>`).join('')}</div>`, p => {
    p.querySelectorAll('[data-rv]').forEach(x => x.onclick = () => { mudarRitmoAvisos(x.dataset.rv); hidePop(); toast('Tempo dos avisos: ' + RITMO_AVISOS.find(([k]) => k === x.dataset.rv)[1].replace(/ \(.*/, '').toLowerCase(), 'comum'); });
  });
}

// menu "Folha e fundo" repensado: áreas à esquerda com cores, prévias maiores (P/M/G), busca e ajustes agrupados
function bgPop(anchor) {
  const bg = S.board.background;
  const sizes = [['s', 'P'], ['m', 'M'], ['l', 'G']], strengths = [['soft', 'Suave'], ['normal', 'Normal'], ['strong', 'Forte']];
  const LINE_COLORS = ['', '#0078d4', '#e81224', '#16c60c', '#7a7574', '#ffffff'];
  const COR_AREA = ['#0f6cbd', '#c239b3', '#107c10', '#ca5010', '#8764b8', '#038387', '#986f0b', '#c50f1f', '#5c2e91', '#486860', '#004e8c', '#8e562e', '#498205', '#a4262c'];
  const pat = bg.pattern || 'none';
  // folhas por área; folhas ligadas a disciplinas ocultas não aparecem (a atual sempre aparece)
  const nomeDe = new Map(PAPERS), ocultas = abasOcultas(), disc = PAPER.PAPER_DISC || {};
  const visivel = k => k === pat || !disc[k] || disc[k].some(d => !ocultas.has(d));
  const grupos = (PAPER.PAPER_GROUPS || [['Folhas', PAPERS.map(([k]) => k)]])
    .map(([n, ks]) => [n, ks.filter(k => nomeDe.has(k) && visivel(k))]).filter(([, ks]) => ks.length);
  const corDe = n => COR_AREA[Math.max(0, grupos.findIndex(([g]) => g === n)) % COR_AREA.length];
  const abaAtual = grupos.find(([, ks]) => ks.includes(pat))?.[0];
  const aba = grupos.some(([n]) => n === cfg.paperTab) ? cfg.paperTab : abaAtual || grupos[0][0];
  const tam = cfg.folhaTam || 'm', DIM = { p: [96, 58], m: [132, 80], g: [180, 110] };
  const cartoes = ks => ks.map(k => `<button class="paper${k === pat ? ' on' : ''}" data-p="${k}" title="${esc(nomeDe.get(k))}"><canvas></canvas><span>${esc(nomeDe.get(k))}</span></button>`).join('');
  const sw = (lista, atual, attr, extra = '') => lista.map(c => c ? `<button class="sw${extra}${c === atual ? ' on' : ''}" data-${attr}="${c}" style="background:${c}" title="${corNome(c)}" aria-label="${corNome(c)}"></button>` : `<button class="sw auto${!atual ? ' on' : ''}" data-${attr}="" title="Automática">A</button>`).join('');
  showPop(anchor, `<div class="fl-topo"><b>Folha e fundo</b>
      <input class="shp-busca fl-busca" id="flFind" placeholder="Procurar folha (ex.: Moody, Smith, pautada)…">
      <div class="seg" title="Tamanho das prévias">${[['p', 'P'], ['m', 'M'], ['g', 'G']].map(([k, n]) => `<button data-ft="${k}" class="${k === tam ? 'on' : ''}">${n}</button>`).join('')}</div></div>
    <div class="fl-corpo"><nav class="fl-areas" id="flAreas">${grupos.map(([n]) => `<button data-pt="${esc(n)}" style="--c:${corDe(n)}" class="${n === aba ? 'on' : ''}"><span class="shp-ico"></span>${esc(n)}</button>`).join('')}</nav>
      <div class="papers fl-grid" id="bgPapers"></div></div>
    <div class="fl-ajustes">
      <div><h4>Malha</h4><div class="seg">${sizes.map(([k, n]) => `<button class="${(bg.size || 'm') === k ? 'on' : ''}" data-s="${k}">${n}</button>`).join('')}</div></div>
      <div><h4>Intensidade</h4><div class="seg">${strengths.map(([k, n]) => `<button class="${(bg.strength || 'normal') === k ? 'on' : ''}" data-st="${k}">${n}</button>`).join('')}</div></div>
      <div><h4>Cor das linhas</h4><div class="swatches">${sw(LINE_COLORS, bg.lineColor || '', 'lc')}</div></div>
      <div><h4>Cor do fundo</h4><div class="swatches">${sw(BG_COLORS, bg.color, 'c', ' sq')}</div></div>
      <div><h4>Textura</h4><div class="seg">${[['', 'Lisa'], ['lousa', 'Lousa de giz']].map(([k, n]) => `<button class="${(bg.textura || '') === k ? 'on' : ''}" data-tx="${k}" title="${k ? 'Manchas de apagador e pó de giz, bem fracas' : 'Fundo liso'}">${n}</button>`).join('')}</div></div>
      ${PG.isPages(S.board) ? `<div><h4>Em volta das páginas</h4><div class="seg">${[['contraste', 'Cinza'], ['igual', 'Cor do fundo']].map(([k, n]) => `<button class="${(bg.mesa || 'contraste') === k ? 'on' : ''}" data-mesa="${k}">${n}</button>`).join('')}</div></div>` : ''}
      ${ANCHORED.has(pat) ? '<div><h4>&nbsp;</h4><button class="btn" id="bgOrigin">Trazer a folha para o centro</button></div>' : ''}
    </div>`, p => {
    p.classList.add('fl-pop', 'fl-t-' + tam);
    const grid = p.querySelector('#bgPapers');
    const previa = () => {
      const [w, h] = DIM[cfg.folhaTam || 'm'], dpr = Math.min(2, devicePixelRatio || 1);
      grid.querySelectorAll('.paper').forEach(b => {
        const k = b.dataset.p, c = b.querySelector('canvas'), zoom = (PAPER.PAPER_PREVIEW?.[k] ?? (k === 'cornell' ? 0.034 : k === 'polar' ? 0.35 : 0.5)) * w / 96;
        c.width = w * dpr; c.height = h * dpr; c.style.width = w + 'px'; c.style.height = h + 'px';
        const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
        R.drawBackground(g, { ...S.board.background, pattern: k, origin: { x: 0, y: 0 } }, { x: w / 2, y: h / 2, zoom }, w, h);
      });
    };
    const center = () => { const c = toWorld(W / 2, H / 2); return { x: Math.round(c.x), y: Math.round(c.y) }; };
    const set = patch => {
      undoStack.push(histEntry()); redoStack = [];   // trocar folha/cor também se desfaz com Ctrl+Z
      S.board.background = { ...S.board.background, ...patch };
      if ('pattern' in patch) delete S.board.background.folhaEstojo;   // folha escolhida à mão fica ao trocar de estojo
      updateUndo(); requestRender(); scheduleSave(); syncToolbar();
      hidePop(); bgPop(anchor);
    };
    const mostra = (ks, cab) => {
      grid.innerHTML = (cab ? `<div class="shp-sec">${cab}</div>` : '') + cartoes(ks);
      grid.querySelectorAll('[data-p]').forEach(x => x.onclick = () => set(ANCHORED.has(x.dataset.p) ? { pattern: x.dataset.p, origin: center() } : { pattern: x.dataset.p }));
      previa();
    };
    const abre = n => {
      cfg.paperTab = n; saveCfg();
      p.querySelectorAll('[data-pt]').forEach(y => y.classList.toggle('on', y.dataset.pt === n));
      grid.style.setProperty('--c', corDe(n));
      mostra(grupos.find(([g]) => g === n)?.[1] || []);
    };
    p.querySelectorAll('[data-pt]').forEach(x => x.onclick = () => abre(x.dataset.pt));
    abre(aba);
    p.querySelector('#flAreas .on')?.scrollIntoView({ block: 'nearest' });
    const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const find = p.querySelector('#flFind');
    find.oninput = () => {
      const q = plain(find.value.trim());
      if (!q) return abre(cfg.paperTab || aba);
      p.querySelectorAll('[data-pt]').forEach(y => y.classList.remove('on'));
      const hits = grupos.flatMap(([, ks]) => ks).filter((k, i, a) => a.indexOf(k) === i && plain(nomeDe.get(k)).includes(q));
      if (hits.length) mostra(hits, `${hits.length} folha${hits.length > 1 ? 's' : ''}`);
      else grid.innerHTML = '<p class="muted">Nenhuma folha com esse nome.</p>';
    };
    find.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') hidePop(); });
    p.querySelectorAll('[data-ft]').forEach(x => x.onclick = () => {
      cfg.folhaTam = x.dataset.ft; saveCfg();
      p.classList.remove('fl-t-p', 'fl-t-m', 'fl-t-g'); p.classList.add('fl-t-' + x.dataset.ft);
      p.querySelectorAll('[data-ft]').forEach(y => y.classList.toggle('on', y === x)); previa();
    });
    p.querySelectorAll('[data-s]').forEach(x => x.onclick = () => set({ size: x.dataset.s }));
    p.querySelectorAll('[data-st]').forEach(x => x.onclick = () => set({ strength: x.dataset.st }));
    p.querySelectorAll('[data-lc]').forEach(x => x.onclick = () => set({ lineColor: x.dataset.lc || null }));
    p.querySelectorAll('[data-c]').forEach(x => x.onclick = () => set({ color: x.dataset.c }));
    p.querySelectorAll('[data-mesa]').forEach(x => x.onclick = () => set({ mesa: x.dataset.mesa }));
    p.querySelectorAll('[data-tx]').forEach(x => x.onclick = () => set({ textura: x.dataset.tx || undefined }));
    p.querySelector('#bgOrigin')?.addEventListener('click', () => set({ origin: center() }));
  });
}

// imagem só do que está selecionado: baixar (com ou sem o fundo) ou copiar para colar em outro programa
function selImagemPop(anchor) {
  showPop(anchor, `<h4>Imagem da seleção</h4><div class="menu">
    <button data-i="baixar">${ICON.download} Baixar PNG</button>
    <button data-i="sem">${ICON.download} Baixar PNG sem fundo</button>
    <button data-i="copiar">${ICON.copy} Copiar a imagem</button></div>`, p => {
    p.querySelectorAll('[data-i]').forEach(x => x.onclick = () => { hidePop(); selImagem(x.dataset.i); });
  });
}
async function selImagem(modo) {
  const itens = S.items.filter(i => sel.has(i.id) && !oculto(i));
  if (!itens.length) return;
  const title = S.board.title;
  const png = R.renderToCanvas({ ...S.board, items: itens }, { scale: 2, pad: 16, transparent: modo === 'sem' })
    .then(c => new Promise(res => c.toBlob(res, 'image/png')));
  if (modo !== 'copiar') return download(await png, safeName(title) + ' (seleção).png');
  // a cópia sai ainda dentro do toque (a imagem vai como promessa); depois o navegador já não deixa escrever
  try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); toast('Imagem copiada: cole com Ctrl+V em outro programa'); }
  catch { toast('Não consegui copiar a imagem; use "Baixar PNG"'); }
}

async function exportPng(transparent = false) {
  if (!S.items.length) return toast('O quadro está vazio');
  const title = S.board.title;
  toast('Gerando imagem…');
  const c = await R.renderToCanvas({ ...S.board, items: visiveis() }, { scale: 2, transparent });
  c.toBlob(b => download(b, safeName(title) + '.png'), 'image/png');
}
async function exportLousa() {
  const data = { ...S.board, items: S.items, view: { ...S.view } };
  delete data._rev; delete data._mkv; // revisão e versão dos marcadores pertencem ao arquivo de origem, não à cópia portátil
  try {
    await embedBoard(data);
    download(new Blob([JSON.stringify(data)], { type: 'application/json' }), safeName(data.title) + '.lousa');
  } catch (e) { toast(e.message, 'grave'); }
}
export async function embedAssets(items) {
  const cache = new Map();
  return Promise.all(items.map(async it => {
    if (it.type !== 'image' || typeof it.src !== 'string' || !it.src.startsWith('/assets/')) return it;
    if (!cache.has(it.src)) cache.set(it.src, fetch(it.src).then(r => {
      if (!r.ok || !r.headers.get('Content-Type')?.startsWith('image/')) throw new Error('Exportação interrompida: imagem ausente ou inválida (' + it.src + ').');
      return r.blob();
    }).then(b => new Promise((res, reject) => {
      const fr = new FileReader(); fr.onload = () => res(fr.result);
      fr.onerror = () => reject(new Error('Não foi possível ler uma imagem para exportar.'));
      fr.readAsDataURL(b);
    })));
    return { ...it, src: await cache.get(it.src) };
  }));
}
// o .lousa inteiro: imagens dos itens e miniaturas dos marcadores embutidas (Ordem 21: a miniatura ficava como
// endereço deste PC). Miniatura que falhar não interrompe: o marcador vai sem ela
export async function embedBoard(data) {
  data.items = await embedAssets(data.items);
  if (Array.isArray(data.marcadores)) data.marcadores = await MK.embutirMinis(data.marcadores, async src => {
    const r = await fetch(src);
    if (!r.ok || !r.headers.get('Content-Type')?.startsWith('image/')) throw new Error('miniatura ausente');
    const b = await r.blob();
    return new Promise((res, reject) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = reject; fr.readAsDataURL(b); });
  });
  return data;
}

function showKeys() {
  const grupos = [
    ['Ferramentas', [['1 a 4', 'Canetas 1 a 4 (P volta à última)'], ['H', 'Marca-texto'], ['K', 'Ponteiro laser'], ['E', 'Borracha'],
      ['L', 'Laço'], ['V', 'Selecionar'], ['T', 'Texto'], ['R', 'Régua (gire com a roda do mouse; Shift = 15°)'],
      ['[  /  ]', 'Caneta mais fina / mais grossa'], ['Botão lateral da caneta', 'Borracha (muda em Caneta e escrita)']]],
    ['Seleção e edição', [['Ctrl + Z / Ctrl + Y', 'Desfazer / refazer (Ctrl + Shift + Z também refaz)'],
      ['Ctrl + C / X / V / D', 'Copiar / recortar / colar / duplicar'], ['Ctrl + A', 'Selecionar tudo'],
      ['Ctrl + G / Ctrl + Shift + G', 'Agrupar / desagrupar'], ['Del ou Backspace', 'Excluir a seleção'], ['Backspace sem seleção', 'Apagar o último item desenhado'], ['Del sem seleção', 'Limpar o quadro (pergunta antes)'],
      ['Enter', 'Editar o texto ou a nota selecionada'], ['Esc', 'Tirar a seleção, fechar menus, sair da apresentação']]],
    ['Páginas e apresentação', [['PageDown / PageUp', 'Próxima / página anterior'], ['→ ← (na apresentação)', 'Passar as páginas'],
      ['Home / End', 'Primeira / última página'], ['Tocar no número da página', 'Ir para uma página (primeira, última, 10 para trás ou para a frente)'],
      ['F5', 'Iniciar a apresentação (botão do passador de slides)'], ['B ou .', 'Tela preta (a mesma tecla, Esc ou um toque voltam)'],
      ['N (na apresentação)', 'Página em branco depois desta'], ['PageDown / PageUp no quadro infinito', 'Descer / subir uma tela'], ['Tab', 'Modo aula: esconde / mostra as barras']]],
    ['Vista e arquivo', [['Espaço + arrastar', 'Mover o quadro'], ['Botão do meio ou direito do mouse', 'Mover o quadro'],
      ['Ctrl + roda', 'Zoom'], ['Ctrl + = / Ctrl + −', 'Aumentar / diminuir o zoom'], ['Ctrl + 0', 'Ajustar à tela'], ['F', 'Enquadrar slide: a página da tela no maior tamanho que cabe; F de novo alterna para um pouco menor, com folga'],
      ['Z', 'Lupa: escolher uma área e ampliar (Z ou Esc volta)'], ['+ / − (com a lupa)', 'Ampliar mais / menos'],
      ['Ctrl + S', 'Salvar agora'], ['F11', 'Tela cheia'], ['F1', 'Ajuda: temas com figuras, atalhos e o tour'], ['/', 'Procurar uma forma pelo nome e pôr no quadro']]],
  ];
  infoBox('Atalhos de teclado', grupos.map(([g, rows]) => `<h4 class="keys-g">${g}</h4><div class="keys">${rows.map(([a, b]) => `<kbd>${a}</kbd><span>${b}</span>`).join('')}</div>`).join(''));
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.();
}

function lighten(hex) {
  const c = hex.replace('#', '');
  const m = i => Math.round(parseInt(c.slice(i, i + 2), 16) * 0.25 + 255 * 0.75).toString(16).padStart(2, '0');
  return '#' + m(0) + m(2) + m(4);
}

function stepWidth(dir) {
  const t = isPen(tool) || isHl(tool) ? tool : (cfg.lastPen || 'pen0');
  const list = isHl(t) ? HL_WIDTHS : PEN_WIDTHS, c = cfg.tools[t];
  let i = list.findIndex(w => w >= c.width);
  if (i < 0) i = list.length - 1;
  c.width = list[Math.max(0, Math.min(list.length - 1, i + dir))];
  saveCfg();
  toast('Espessura: ' + c.width);
  syncPresentBar();
  requestRender(false);
}

export function tabletCfg() { return cfg.tablet; }
export function saveTabletCfg() { saveCfg(); }


// ================= páginas (caderno A4 / slides) =================
let present = false;
function curPage() {
  if (!S || !PG.isPages(S.board)) return 0;
  return PG.pageIndexAt(S.board.layout, toWorld(W / 2, H / 2).y);
}

// vista que enquadra a página i (fill: ocupa a tela toda, para apresentar)
function vistaDaPagina(i, fill) {
  const r = PG.pageRect(S.board.layout, i);
  if (fill) {
    const z = Math.max(0.1, Math.min(4, Math.min(W / r.w, H / r.h)));
    return { zoom: z, x: W / 2 - (r.x + r.w / 2) * z, y: H / 2 - (r.y + r.h / 2) * z };
  }
  const a = areaLivre(), z = Math.max(0.1, Math.min(4, Math.min((a.r - a.l) / r.w, (a.b - a.t) / r.h)));
  return { zoom: z, x: (a.l + a.r) / 2 - (r.x + r.w / 2) * z, y: (a.t + a.b) / 2 - (r.y + r.h / 2) * z };
}
// B1 (P68 item 4): a parte da tela que as barras não cobrem, para a página enquadrada não ficar embaixo delas (numa
// tela de 890 x 460, as barras das laterais, de cima e de baixo encostavam no slide). Sem barras (modo aula), as
// margens de antes. Barras soltas no meio da tela não contam se esmagariam a página a menos da metade da tela
function areaLivre() {
  let l = 0, r = W, t = 0, b = H, alguma = false;
  const board = $('board');
  if (board && !board.classList.contains('clean')) for (const el of board.querySelectorAll('.bar')) {
    if (el.hidden || el.classList.contains('selbar') || el.classList.contains('presentbar') || !el.offsetWidth) continue;
    const q = el.getBoundingClientRect();
    if (q.width < 4 || q.height < 4 || q.right <= 0 || q.left >= W || q.bottom <= 0 || q.top >= H) continue;
    alguma = true;
    if (q.height > q.width) { if (q.left + q.width / 2 < W / 2) l = Math.max(l, q.right); else r = Math.min(r, q.left); }
    else if (q.top + q.height / 2 < H / 2) t = Math.max(t, q.bottom);
    else b = Math.min(b, q.top);
  }
  if (!alguma) return { l: 28, r: W - 28, t: 64, b: H - 70 };
  l = Math.max(l + 10, 16); r = Math.min(r - 10, W - 16); t = Math.max(t + 10, 16); b = Math.min(b - 10, H - 16);
  if (r - l < W * 0.5) { l = 28; r = W - 28; }
  if (b - t < H * 0.5) { t = 64; b = H - 70; }
  return { l, r, t, b };
}
// enquadra a página i (fill: ocupa a tela toda, para apresentar)
// na apresentação com o quadro ampliado (lupa ou Ctrl+roda), o slide seguinte abre com a mesma
// ampliação e no mesmo ponto do slide; e mudar de página interrompe uma animação de vista em curso (ela puxava a tela
// de volta para a página antiga)
function goToPage(i, fill = false) {
  if (!S || !PG.isPages(S.board)) return;
  animVista++;
  if (!voltando && pilhaVoltar.length) { pilhaVoltar = []; syncVoltar(); }   // mudou de página à mão: o "Voltar" sai (A1)
  const L = S.board.layout, de = curPage();
  i = Math.max(0, Math.min(L.count - 1, i));
  const alvo = vistaDaPagina(i, fill);
  const ampliado = present && fill && S.view.zoom > vistaDaPagina(de, true).zoom * 1.05;
  if (ampliado) {
    const a = PG.pageRect(L, de), b = PG.pageRect(L, i), z = S.view.zoom;
    S.view = { zoom: z, x: S.view.x - (b.x - a.x) * z, y: S.view.y - (b.y - a.y) * z };
    if (zoomLens?.modo === 'ampliado') zoomLens.antes = alvo;
    else if (zoomLens) { zoomLens = null; syncPresentBar(); }
  } else {
    if (zoomLens) { zoomLens = null; syncPresentBar(); }   // sem ampliação, mudar de página desfaz a lupa
    S.view = alvo;
  }
  viewChanged();
  precarregarVizinhas(i);
}
// a página atual, a anterior e as duas seguintes: imagens importadas já decodificadas para a próxima troca
function precarregarVizinhas(i) {
  const L = S.board.layout, perto = new Set([i - 1, i, i + 1, i + 2]);
  R.precarregarImagens(S.items.filter(it => it.type === 'image' && it.locked && perto.has(PG.pageOf(L, it))));
}

// enquadrar slide (F): a página que mais aparece na tela volta ao maior tamanho que cabe no espaço livre entre as
// barras abertas naquele momento, centralizada; depois o professor move e amplia à vontade
function barrasVisiveis() {
  return [...document.querySelectorAll('#board .bar:not(.selbar):not(.presentbar)')]
    .filter(b => !b.hidden && getComputedStyle(b).display !== 'none' && getComputedStyle(b).visibility !== 'hidden')
    .map(b => b.getBoundingClientRect());
}
// dois níveis: o maior que cabe e um menor (85%), com folga em volta; apertar de novo com o slide enquadrado alterna,
// e o nível usado fica guardado para a próxima vez
const ENQ_MENOR = 0.85;
let ultimoEnq = null;   // { quadro, alvo } da última vez, para saber se o slide continua enquadrado
function enquadrarSlide() {
  if (!S || !PG.isPages(S.board)) return toast('Enquadrar slide vale para quadros com páginas (PDF, apresentação ou caderno)');
  const v = S.view, u = ultimoEnq?.quadro === S ? ultimoEnq.alvo : null;
  const parado = u && [[v.zoom, u.zoom], [v.x, u.x], [v.y, u.y]].every(([p, q]) => Math.abs(p - q) <= Math.max(2, Math.abs(q) * 0.01));
  if (parado) { cfg.enquadrar = cfg.enquadrar === 'menor' ? 'maior' : 'menor'; saveCfg(); toast(cfg.enquadrar === 'menor' ? 'Enquadrar: menor, com folga' : 'Enquadrar: maior que cabe', 'breve'); }
  const a = toWorld(0, 0), b = toWorld(W, H), L = S.board.layout;
  const i = PG.paginaMaisVisivel(L, { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y });
  if (zoomLens) { zoomLens = null; setCursor(); syncPresentBar(); }
  const area = present ? { x: 0, y: 0, w: W, h: H } : PG.areaLivre(W, H, barrasVisiveis());
  const alvo = PG.vistaEnquadrada(PG.pageRect(L, i), W, H, present ? 0 : 6, area, cfg.enquadrar === 'menor' ? ENQ_MENOR : 1);
  ultimoEnq = { quadro: S, alvo };
  animarVista(alvo);
}

function updatePageBar() {
  const bar = $('pagebar');
  if (!bar) return;
  const on = !!S && PG.isPages(S.board);
  bar.hidden = !on;
  if (!on) { if (!$('notasPanel').hidden) toggleNotasPanel(false); return; }
  const n = S.board.layout.count, c = curPage() + 1;
  $('pgLabel').textContent = `Página ${c} de ${n}`;
  $('ppLabel').textContent = `${c} / ${n}`;
  if (!$('pagesPanel').hidden) markPanel();
  syncNotasPanel();
  if (notasCanal) enviarNotas();
  syncMarcarBtn();
}

// ================= notas do professor (P64 i) =================
// Painel Notas: a nota da página que está na tela, gravada como item invisível (notas.js). Na apresentação com a tela
// estendida (Win + P, Estender), a janela das notas (#/notas/<quadro>) fica na tela do professor e recebe a página
// atual por BroadcastChannel; com uma tela só (ou Duplicar), os alunos veriam as notas: só o aviso.
let notasPagina = -1, notaPendente = false, notasTimer = 0, notasCanal = null, notasUltima = '';
function toggleNotasPanel(show = $('notasPanel').hidden) {
  if (!show) gravarNotaJa();
  $('notasPanel').hidden = !show;
  notasPagina = -1;
  if (show) { syncNotasPanel(); $('notasTexto').focus(); }
}
function syncNotasPanel() {
  if ($('notasPanel').hidden || !S || !PG.isPages(S.board)) return;
  const i = curPage(), L = S.board.layout;
  if (i === notasPagina && (notaPendente || document.activeElement === $('notasTexto'))) return;   // não apaga o que está sendo escrito
  gravarNotaJa();
  notasPagina = i;
  $('notasTitulo').textContent = `Notas da página ${i + 1}`;
  $('notasTexto').value = NT.textoDaPagina(S.items, L, i);
  const n = NT.paginasComNota(S.items, L).length;
  $('notasDica').textContent = n ? `${n} ${n === 1 ? 'página com nota' : 'páginas com nota'} neste quadro` : 'Nenhuma página com nota ainda';
}
function gravarNotaJa() {
  clearTimeout(notasTimer); notasTimer = 0;
  if (!notaPendente) return;
  notaPendente = false;
  if (!S || !PG.isPages(S.board) || notasPagina < 0 || notasPagina >= S.board.layout.count) return;
  const L = S.board.layout, texto = $('notasTexto').value;
  if (texto !== NT.textoDaPagina(S.items, L, notasPagina)) commit(NT.comNota(S.items, L, notasPagina, texto, newId));
}
function canalNotas() {
  if (!notasCanal && typeof BroadcastChannel === 'function') {
    notasCanal = new BroadcastChannel(NT.CANAL);
    notasCanal.onmessage = e => {
      const d = e.data || {};
      if (!S || d.quadro !== S.id) return;
      if (d.pedir) enviarNotas(true);
      else if (present && (d.ir === 1 || d.ir === -1)) goToPage(curPage() + d.ir, true);   // passar o slide pela janela das notas
    };
  }
  return notasCanal;
}
function enviarNotas(forcar = false) {
  if (!S || !PG.isPages(S.board)) return;
  const m = { ...NT.mensagemDaPagina(S.id, S.items, S.board.layout, curPage()), titulo: S.board.title || '', apresentando: present };
  const chave = JSON.stringify(m);
  if (!forcar && chave === notasUltima) return;
  notasUltima = chave;
  canalNotas()?.postMessage(m);
}
const temNotas = () => !!S && S.items.some(NT.ehNota);
// tela estendida (Win + P, Estender); __gizTelasTeste é o gancho dos testes sem janela (uma ou duas telas)
const telaEstendida = () => (typeof window.__gizTelasTeste === 'boolean' ? window.__gizTelasTeste : !!screen.isExtended);
// Saiu da apresentação (Esc, Sair, fim da tela cheia): a janela das notas fecha (no navegador, ela mesma, pelo canal) e,
// na janela própria, o programa fecha as notas e devolve a lousa à tela principal, no tamanho de antes, pela marca no
// título (o mesmo aviso do fechar: sem ponte de comandos). Se as notas não fecharem, elas mostram que a apresentação
// terminou.
function fimDaApresentacao() {
  if (!S) return;
  if (notasCanal) notasCanal.postMessage({ quadro: S.id, fim: true });
  const t = document.title;
  document.title = NT.MARCA_FIM;
  setTimeout(() => { if (document.title === NT.MARCA_FIM) document.title = t; }, 300);
}
function abrirJanelaNotas(pediu = false) {
  const o = pediu ? (telaEstendida() ? 'janela' : 'aviso') : NT.abrirNotasAoApresentar(temNotas(), telaEstendida());
  if (o === 'aviso') return toast(NT.AVISO_UMA_TELA, 'grave');
  if (o !== 'janela') return;
  canalNotas();
  // na janela própria (Windows), o programa cria esta janela na tela principal e leva a apresentação para a outra
  window.open(`/#/notas/${encodeURIComponent(S.id)}`, 'gizNotas', 'popup,width=900,height=640');
  setTimeout(() => enviarNotas(true), 400);
}

function itemsShift(items, fromY, dy) {
  return items.map(it => { const b = R.bbox(it); return b.y + b.h / 2 > fromY ? R.transformItem(it, 0, dy) : it; });
}

function insertPageAfter(i, extra = []) {
  // o mesmo limite da importação e do PDF (auditoria de 29/10/2026, GL-M2): a 501ª página não abriria em outro PC
  if (S.board.layout.count >= PG.MAX_PAGINAS) { toast(`Este quadro já tem ${PG.MAX_PAGINAS} páginas, o máximo. Comece um quadro novo.`, 'comum'); return false; }
  const L = S.board.layout, step = L.h + L.gap, cut = PG.pageRect(L, i).y + L.h + L.gap / 2;
  const items = itemsShift(S.items, cut, step);
  commit([...items, ...extra.map(it => R.transformItem(it, 0, 0))], { ...L, count: L.count + 1 });
  marcadoresSeguem(y => (y > cut ? y + step : y));
  goToPage(i + 1, present);
  refreshPanel();
}
function addBlankAfter() {
  if (!PG.isPages(S.board)) return toast('O quadro livre não tem páginas: é só continuar escrevendo ao lado');   // tecla N (D6 das provas da 1.17.0)
  if (insertPageAfter(curPage()) !== false) toast('Página em branco inserida');
}

function duplicatePage(i) {
  const L = S.board.layout, step = L.h + L.gap;
  const copies = regroup(S.items.filter(it => PG.pageOf(L, it) === i).map(it => freshIds(R.transformItem(it, 0, step))));
  insertPageAfter(i, copies);
}

async function deletePage(i) { return deletePages([i]); }

// exclui várias páginas de uma vez (ex.: 2 páginas de um PDF de 20); um único passo no desfazer
async function deletePages(list) {
  const L = S.board.layout;
  const idx = [...new Set(list)].filter(i => i >= 0 && i < L.count).sort((a, b) => b - a);
  if (!idx.length) return;
  if (idx.length >= L.count) return toast('O caderno precisa de pelo menos uma página');
  const nomes = idx.length === 1 ? `a página ${idx[0] + 1}` : `${idx.length} páginas (${[...idx].reverse().map(i => i + 1).join(', ')})`;
  const temAlgo = S.items.some(it => idx.includes(PG.pageOf(L, it)));
  if (temAlgo && !await confirmBox(`Excluir ${nomes}?`, 'O que estiver nelas (inclusive o PDF/slide) será apagado. Dá para desfazer com Ctrl+Z.', 'Excluir', true)) return;
  const step = L.h + L.gap;
  let items = S.items;
  for (const i of idx) {   // da última para a primeira: os índices das que faltam não mudam
    const cut = PG.pageRect(L, i).y + L.h + L.gap / 2;
    items = itemsShift(items.filter(it => PG.pageOf(L, it) !== i), cut, -step);
  }
  clearSel();
  commit(items, { ...L, count: L.count - idx.length });
  // o marcador de uma página excluída sai junto (Ctrl+Z o traz de volta); os de depois sobem com o conteúdo
  const saiu = marcadoresSeguem(y => { const p = Math.floor((y + L.gap / 2) / step); return idx.includes(p) ? null : y - step * idx.filter(i => i < p).length; });
  goToPage(Math.min(idx[idx.length - 1], L.count - idx.length - 1), present);
  panelSel.clear();
  refreshPanel(true);
  toast((idx.length === 1 ? 'Página excluída' : `${idx.length} páginas excluídas`) + (saiu ? (saiu === 1 ? ', com o marcador dela' : `, com ${saiu} marcadores`) : ''));
}

function addPageEnd() { insertPageAfter(S.board.layout.count - 1); }

async function convertToA4() {
  const kinds = Object.entries(PG.SIZES).filter(([k]) => k.startsWith('a'));
  showPop($('bMenu'), `<h4>Transformar em caderno</h4><div class="menu">${kinds.map(([k, s]) => `<button data-k="${k}">${s.label}</button>`).join('')}</div>
    <small class="tb-note">O conteúdo atual vai para o início da primeira página; dá para desfazer.</small>`, p => {
    p.querySelectorAll('[data-k]').forEach(x => x.onclick = () => {
      hidePop();
      const lay = PG.makeLayout(x.dataset.k, 1);
      const b = R.unionBox(S.items);
      let items = S.items;
      if (b) {
        items = S.items.map(it => R.transformItem(it, 40 - b.x, 40 - b.y));
        lay.count = Math.max(1, Math.ceil((b.h + 80) / (lay.h + lay.gap)));
      }
      commit(items, lay);
      goToPage(0);
    });
  });
}

async function importSlidesIntoBoard(file, imagens = null) {
  try {
    toast('Importando ' + (imagens ? (imagens.length === 1 ? imagens[0].name : imagens.length + ' imagens') : file.name) + '…', 'andamento');
    const alvo = S;
    // F4 (26/11/2026): imagens entram como páginas novas, uma por imagem, sem a grade de escolher páginas
    const esc = imagens ? await slidesFromImages(imagens, (m, a) => toast(m, 'andamento', a))
      : await paginasEscolhidas(file, (m, a) => toast(m, 'andamento', a));
    if (!esc) return toast('Importação cancelada.', 'comum');
    if (S !== alvo) return toast('Importação cancelada: o quadro foi fechado durante a conversão.', 'comum');
    toast('Inserindo…', 'comum');
    const { size, srcs, sizes, videos } = esc;
    let L = S.board.layout, items = S.items, start;
    if (!PG.isPages(S.board)) {
      L = PG.makeLayout('custom', srcs.length, size);
      // o conteúdo livre que já existia vai para depois dos slides
      const b = R.unionBox(items);
      if (b) { const y0 = srcs.length * (L.h + L.gap); items = items.map(it => R.transformItem(it, 40 - b.x, y0 + 40 - b.y)); L.count += Math.ceil((b.h + 80) / (L.h + L.gap)); }
      start = 0;
    } else {
      start = curPage() + 1;
      const cut = PG.pageRect(L, start - 1).y + L.h + L.gap / 2;
      items = itemsShift(items, cut, srcs.length * (L.h + L.gap));
      L = { ...L, count: L.count + srcs.length };
    }
    if (L.count > PG.MAX_PAGINAS) throw new Error(`Com estes slides o quadro passaria de ${PG.MAX_PAGINAS} páginas, o máximo. Use um quadro novo para eles.`);
    const eraPaginas = PG.isPages(S.board), corte = eraPaginas ? PG.pageRect(L, start - 1).y + L.h + L.gap / 2 : 0;
    commit([...items, ...slideItems(L, srcs, start, sizes, videos)], L);
    if (eraPaginas) marcadoresSeguem(y => (y > corte ? y + srcs.length * (L.h + L.gap) : y));
    goToPage(start);
    toast(`${srcs.length} página(s) importada(s)`);
    refreshPanel();
  } catch (e) { toast(e.message, 'grave'); }
}

// a imagem travada (PDF/slide importado) que forma o fundo da página i; null se a página não tem
function imagemDaPagina(i) {
  if (!S || !PG.isPages(S.board)) return null;
  const L = S.board.layout, r = PG.pageRect(L, i);
  let melhor = null;
  for (const it of S.items) {
    if (it.type !== 'image' || !it.locked || PG.pageOf(L, it) !== i) continue;
    const a = Math.min(it.w, r.w) * Math.min(it.h, r.h);
    if (a > r.w * r.h * 0.25 && (!melhor || a > melhor.a)) melhor = { it, a };
  }
  return melhor?.it || null;
}
// "Trocar a imagem desta página" (retorno da aula de 04/11/2026): a página importada já vinha com marcações que a
// borracha não tira. Troca só a imagem do fundo, pela de outro arquivo (imagem, PDF ou apresentação), no mesmo lugar
// da pilha: tudo o que foi escrito no Giz Livre continua por cima. Ctrl+Z desfaz.
async function trocarImagemDaPagina(i, file) {
  const velha = imagemDaPagina(i);
  if (!velha) return toast('Esta página não tem imagem importada para trocar.', 'comum');
  const alvo = S;
  try {
    let src, size;
    if (/^image\//.test(file.type)) {
      toast('Lendo ' + file.name + '…', 'andamento');
      src = await uploadAsset(file);
      const im = new Image(); im.src = src; await im.decode();
      size = { w: im.naturalWidth, h: im.naturalHeight };
    } else {
      toast('Lendo ' + file.name + '…', 'andamento');
      const esc = await paginasEscolhidas(file, (m, a) => toast(m, 'andamento', a));
      if (!esc) return toast('Troca cancelada.', 'comum');
      if (esc.srcs.length > 1) toast('Usei a primeira página marcada.', 'comum');
      src = esc.srcs[0]; size = esc.sizes[0];
    }
    if (S !== alvo) return toast('Troca cancelada: o quadro foi fechado.', 'comum');
    // durante a leitura o professor pode ter inserido ou excluído páginas: a imagem é achada de novo pelo id (revisão
    // da 1.17.3-rc.1, achado 5); se saiu, nada é trocado e o aviso diz isso
    const atual = S.items.find(it => it.id === velha.id);
    if (!atual) return toast('Troca cancelada: a página mudou enquanto o arquivo era lido.', 'comum');
    const pg = PG.pageOf(S.board.layout, atual), r = PG.pageRect(S.board.layout, pg);
    let w = r.w, h = r.h;
    if (size?.w > 0 && size?.h > 0) { const f = Math.min(r.w / size.w, r.h / size.h); w = size.w * f; h = size.h * f; }
    // o mesmo id e a mesma camada da imagem antiga: com "Escrever no rascunho" ligado, um id novo levava a página para
    // o rascunho, e "Limpar rascunho" a apagava (revisão da 1.17.3-rc.1, achado 1)
    const { id: _i, src: _s, x: _x, y: _y, w: _w, h: _h, ...resto } = atual;
    const nova = { ...resto, id: atual.id, type: 'image', locked: true, x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h, src };
    commit(S.items.map(it => it === atual ? nova : it));
    refreshPanel();
    toast(`Imagem da página ${pg + 1} trocada. O que foi escrito continua por cima; Ctrl+Z desfaz.`, 'comum');
  } catch (e) { toast(e.message, 'grave'); }
}
function escolherImagemDaPagina(i) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*,.pdf,application/pdf,.pptx,.ppt,.ppsx,.pps,.potx,.odp,.otp,.key';
  inp.onchange = () => { const f = inp.files[0]; if (f) trocarImagemDaPagina(i, f); };
  inp.click();
}

async function exportPdfFile() {
  const title = S.board.title;
  try {
    toast('Gerando PDF…', 'andamento');
    const blob = await PG.exportPdf({ ...S.board, items: visiveis() });
    download(blob, safeName(title) + '.pdf');
    toast('PDF pronto');
  } catch (e) { toast(e.message, 'grave'); }
}
async function printNow() {
  toast('Preparando impressão…');
  await PG.printBoard({ ...S.board, items: visiveis() });
}

// painel lateral com as miniaturas das páginas
function togglePagesPanel(show) {
  const p = $('pagesPanel');
  p.hidden = !show;
  if (show) refreshPanel(true);
}
let panelTimer = 0;
const panelSel = new Set();   // páginas marcadas no painel para excluir de uma vez
function syncPanelSel() {
  const b = $('ppDel');
  if (b) { b.hidden = !panelSel.size; b.textContent = `Excluir ${panelSel.size} página${panelSel.size > 1 ? 's' : ''}`; }
}
// A lista tem um cartão por página, montado na hora; a miniatura só é desenhada quando o cartão aparece na lista
// (ou está perto), fica guardada e só é refeita se o conteúdo daquela página mudou. Com 400 slides, abrir o painel e
// escrever com ele aberto custam o mesmo que com 10.
const thumbCache = new Map();   // página -> { sig, canvas }
const panelVis = new Set();     // páginas cujo cartão está visível (ou quase) na lista
let panelObs = null, panelOcupado = false, panelDeNovo = false;
function assinaturaPagina(i) {
  const L = S.board.layout, r = PG.pageRect(L, i), bg = S.board.background;
  let s = `${L.w}x${L.h}|${bg.color}|${bg.pattern}|${bg.mesa || ''}`;
  for (const it of S.items) {
    const b = R.bbox(it);
    if (R.boxesTouch(b, r)) s += `|${it.id}:${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.w)},${Math.round(b.h)}:${it.color || ''}:${(it.text || '').length}:${it.pts?.length || 0}:${it.src?.length || 0}:${it.camada || ''}`;
  }
  return s;
}
function montarListaPaginas(list, L) {
  panelObs?.disconnect();
  panelVis.clear();
  panelObs = new IntersectionObserver(ents => {
    for (const e of ents) { const i = +e.target.dataset.i; if (e.isIntersecting) panelVis.add(i); else panelVis.delete(i); }
    desenharMiniaturas();
  }, { rootMargin: '600px 0px' });
  list.innerHTML = '';
  list.dataset.quadro = S.id;
  const ph = Math.round(150 * L.h / L.w);
  for (let i = 0; i < L.count; i++) {
    const b = document.createElement('div');
    b.className = 'pthumb'; b.dataset.i = i; b.tabIndex = 0;
    const c = thumbCache.get(i)?.canvas || Object.assign(document.createElement('canvas'), { width: 150, height: ph, className: 'pcanvas' });
    const ck = Object.assign(document.createElement('input'), { type: 'checkbox', className: 'pp-ck', title: 'Marcar para excluir', checked: panelSel.has(i) });
    ck.onclick = e => { e.stopPropagation(); ck.checked ? panelSel.add(i) : panelSel.delete(i); b.classList.toggle('marked', ck.checked); syncPanelSel(); };
    const del = Object.assign(document.createElement('button'), { className: 'ib pp-del', title: 'Excluir esta página', innerHTML: ICON.trash });
    del.onclick = e => { e.stopPropagation(); deletePages([i]); };
    b.classList.toggle('marked', panelSel.has(i));
    b.append(c, Object.assign(document.createElement('span'), { textContent: i + 1 }), ck, del);
    b.onclick = () => goToPage(i);
    b.onkeydown = e => { if (e.key === 'Enter') goToPage(i); if (e.key === 'Delete') deletePages([i]); };
    list.appendChild(b);
    panelObs.observe(b);
  }
}
// desenha, uma por vez, as miniaturas visíveis que estão faltando ou desatualizadas.
// D10 (relato de 19/11/2026: "movi para o início, ele não carregava os slides"): a fila é escolhida de novo a cada
// miniatura, primeiro as que estão na tela (as mais perto do topo da lista), e a que saiu da tela no meio do caminho
// fica para depois. Uma miniatura desenhada sem a imagem (ainda chegando) não é guardada como pronta: volta para a fila
// e é refeita em seguida; antes ela ficava em branco para sempre.
let panelRefazer = 0;
function proximaMiniatura(list) {
  const topo = list.scrollTop, base = topo + list.clientHeight, L = S.board.layout;
  let melhor = -1, dist = Infinity;
  for (const i of panelVis) {
    if (i >= L.count) continue;
    const g = thumbCache.get(i);
    if (g && (!g.incompleta || g.tentativas >= 6) && g.sig === assinaturaPagina(i)) {   // 6 tentativas: imagem que não vem mais
      const b = list.querySelector(`.pthumb[data-i="${i}"]`);
      if (b && b.firstChild !== g.canvas) b.replaceChild(g.canvas, b.firstChild);
      continue;
    }
    const b = list.querySelector(`.pthumb[data-i="${i}"]`);
    if (!b) continue;
    const y = b.offsetTop, naTela = y + b.offsetHeight >= topo && y <= base;
    const d = naTela ? y - topo : 1e6 + Math.abs(y - topo);   // as da tela antes das da margem
    if (d < dist) { dist = d; melhor = i; }
  }
  return melhor;
}
async function desenharMiniaturas() {
  if (panelOcupado) { panelDeNovo = true; return; }
  panelOcupado = true;
  let faltou = false;
  try {
    do {
      panelDeNovo = false;
      const list = $('ppList'), alvo = S;
      if (!list || $('pagesPanel').hidden || !S || !PG.isPages(S.board)) break;
      for (let n = 0; n < 2000; n++) {
        if (S !== alvo) break;
        const i = proximaMiniatura(list);
        if (i < 0) break;
        const sig = assinaturaPagina(i);
        const c = await PG.renderPage({ ...S.board, items: visiveis() }, i, 150 / S.board.layout.w);   // sem o escondido até a aula
        c.className = 'pcanvas';
        if (S !== alvo) break;
        const antes = thumbCache.get(i);
        thumbCache.set(i, { sig, canvas: c, incompleta: c.incompleta, tentativas: antes?.sig === sig && antes.incompleta ? antes.tentativas + 1 : 1 });
        const b = list.querySelector(`.pthumb[data-i="${i}"]`);
        if (b && b.firstChild !== c) b.replaceChild(c, b.firstChild);
        if (c.incompleta) { faltou = true; break; }   // a imagem ainda chega: tenta de novo daqui a pouco, sem girar em falso
      }
    } while (panelDeNovo);
  } finally { panelOcupado = false; }
  if (faltou) { clearTimeout(panelRefazer); panelRefazer = setTimeout(desenharMiniaturas, 400); }
}
function refreshPanel(now = false) {
  const p = $('pagesPanel');
  if (!p || p.hidden || !S || !PG.isPages(S.board)) return;
  clearTimeout(panelTimer);
  panelTimer = setTimeout(() => {
    const L = S.board.layout, list = $('ppList');
    if (list.dataset.quadro !== S.id) thumbCache.clear();
    for (const i of [...panelSel]) if (i >= L.count) panelSel.delete(i);
    if (list.dataset.quadro !== S.id || list.childElementCount !== L.count) montarListaPaginas(list, L);
    else list.querySelectorAll('.pthumb').forEach(b => {
      const i = +b.dataset.i, m = panelSel.has(i);
      b.classList.toggle('marked', m);
      const ck = b.querySelector('.pp-ck'); if (ck) ck.checked = m;
    });
    syncPanelSel();
    markPanel();
    desenharMiniaturas();
  }, now ? 0 : 600);
}
function markPanel() {
  const c = curPage();
  document.querySelectorAll('#ppList .pthumb').forEach(b => b.classList.toggle('on', +b.dataset.i === c));
}

function pageMenu(anchor) {
  const i = curPage(), n = i + 1, tot = S.board.layout.count;
  // "esta página" = a que está no centro da tela; o número deixa claro qual é
  showPop(anchor, `<div class="menu">
      <div class="menu-cab">Página ${n} de ${tot} <small>(a que está no centro da tela)</small></div>
      <button data-a="ins">${ICON.plus} Nova página depois da página ${n}</button>
      <button data-a="fim">${ICON.plus} Nova página no fim</button>
      <button data-a="dup">${ICON.copy} Duplicar a página ${n}</button>
      <button data-a="del" class="danger">${ICON.trash} Excluir a página ${n}</button>
      <hr>
      <button data-a="all">${ICON.gallery} Ver todas as páginas</button>
      <button data-a="slides">${ICON.slides} Inserir PDF, apresentação ou imagens aqui</button>
      ${imagemDaPagina(i) ? `<button data-a="trocarImg" title="Troca só a imagem importada desta página (por outra imagem, PDF ou apresentação); o que foi escrito no Giz Livre continua por cima">${ICON.slides} Trocar a imagem da página ${n}</button>` : ''}
      <button data-a="present">${ICON.present} Apresentar</button>
    </div>`, p => {
    p.querySelector('[data-a="trocarImg"]')?.addEventListener('click', () => { hidePop(); escolherImagemDaPagina(i); });
    p.querySelector('[data-a="ins"]').onclick = () => { hidePop(); insertPageAfter(i); };
    p.querySelector('[data-a="fim"]').onclick = () => { hidePop(); addPageEnd(); };
    p.querySelector('[data-a="dup"]').onclick = () => { hidePop(); duplicatePage(i); };
    p.querySelector('[data-a="del"]').onclick = () => { hidePop(); deletePage(i); };
    p.querySelector('[data-a="all"]').onclick = () => { hidePop(); togglePagesPanel(true); };
    p.querySelector('[data-a="slides"]').onclick = () => { hidePop(); $('slideFile').click(); };
    p.querySelector('[data-a="present"]').onclick = () => { hidePop(); setPresent(true); };
  }, 'above');
}

// modo apresentação: tela cheia, só a mini-bandeja; setas/PageDown passam a página
// tela preta (botão do passador de slides): cobre tudo; qualquer tecla ou toque volta, e a tecla que voltou não faz mais nada
let telaPretaEl = null;
function telaPreta(on = !telaPretaEl) {
  if (!on) { telaPretaEl?.remove(); telaPretaEl = null; return; }
  if (telaPretaEl) return;
  telaPretaEl = document.createElement('div');
  telaPretaEl.style.cssText = 'position:fixed;inset:0;background:#000;z-index:2147483000;cursor:none';
  telaPretaEl.addEventListener('pointerdown', ev => { ev.preventDefault(); ev.stopPropagation(); telaPreta(false); });
  document.body.appendChild(telaPretaEl);
}
addEventListener('keydown', e => {
  if (!telaPretaEl || ['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
  e.preventDefault(); e.stopImmediatePropagation(); telaPreta(false);
}, true);

function setPresent(on) {
  const saiu = present && !on;
  present = !!on;
  pilhaVoltar = []; syncVoltar();
  zoomLens = null;
  const b = $('board');
  b.classList.toggle('present', present);
  $('presentbar').hidden = !present;
  syncFitas();   // fitinhas dos marcadores: escondidas da turma na apresentação, de volta ao sair
  if (present) {
    verEscondidos = false; syncRevelar();   // o contorno dos escondidos nunca vai para a projeção
    syncFitas();
    togglePagesPanel(false);
    toggleNotasPanel(false);
    $('ppNotas').hidden = !temNotas();
    if (PG.isPages(S.board)) abrirJanelaNotas();   // antes da tela cheia, ainda no toque do professor (window.open)
    // F9: a barra começa como o professor deixou na última apresentação; escondida, um aviso curto lembra como trazer
    b.classList.toggle('barra-oculta', !!cfg.barraApresOculta);
    if (cfg.barraApresOculta) toast('A barra está escondida: toque na alça embaixo ou aperte Tab', 'comum');
    // com o Esc preso na tela cheia (WebView2/Chromium), o Esc chega à página e fecha a camada de cima; segurar o Esc
    // ainda sai da tela cheia. Sem a trava (WebKitGTK), o fullscreenchange abaixo faz o mesmo papel
    document.documentElement.requestFullscreen?.().then(() => navigator.keyboard?.lock?.(['Escape'])).catch(() => {});
    // o quadro pode ter fechado nesse meio-tempo (voltar à galeria logo depois de começar): sem ele, nada a enquadrar
    setTimeout(() => { if (!S) return; resize(); if (PG.isPages(S.board)) goToPage(curPage(), true); syncPresentBar(); }, 250);
  } else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  // enquadra a página de novo depois de a tela assentar; se um voo ou salto começou nesse meio-tempo (abrir pelo
  // marcador), ele manda: enquadrar aqui parava o voo no meio, 2 ou 3 slides antes do marcador (P68 item 1)
  const marca = animVista;
  if (!present) setTimeout(() => { if (S) { resize(); if (PG.isPages(S.board) && animVista === marca) goToPage(curPage()); } }, 250);
  if (notasCanal) enviarNotas(true);   // a janela das notas sabe que a apresentação acabou
  if (saiu) fimDaApresentacao();
}
// lupa de apresentação (como no PowerPoint): um retângulo segue o ponteiro; o toque amplia aquela área
let zoomLens = null;   // { modo: 'escolher' | 'ampliado', w: largura do retângulo em px de tela, antes: vista anterior }
function lupaX() { return LUPA_NIVEIS.includes(cfg.lupaX) ? cfg.lupaX : 3; }
function lensRect() {
  const w = W / lupaX(), h = w * H / W, c = hover || { x: W / 2, y: H / 2 };
  return { x: c.x - w / 2, y: c.y - h / 2, w, h };
}
function toggleZoomLens() {
  if (zoomLens?.modo === 'ampliado') return sairZoomLens();
  if (zoomLens) { zoomLens = null; setCursor(); syncPresentBar(); requestRender(false); return; }
  zoomLens = { modo: 'escolher' };
  setCursor('none');
  // na apresentação o aviso cobriria o − e + da própria barra
  if (!present) toast('Toque onde quer ampliar · − e + na barra mudam quanto amplia · Esc cancela', 'comum');
  syncPresentBar(); requestRender(false);
}
// a animação para se outra começar, se a página mudar (goToPage) ou se o professor mexer na vista no meio dela
// T3 (25/11/2026): o voo só andava a cada quadro de animação (requestAnimationFrame), e a página não recebe quadros
// enquanto está escondida (janela minimizada, coberta ou noutra área de trabalho, ou o navegador sem tempo para
// desenhar): o voo ficava parado no meio, num slide qualquer, até a página voltar. Agora, passado o tempo do voo, um
// relógio comum termina o voo no destino, se nada o interrompeu; os quadros que chegarem depois não fazem mais nada
let animVista = 0;
function animarVista(alvo, ms = 280) {
  const id = ++animVista, de = { ...S.view }, t0 = performance.now(), quadro = S;
  let ultimo = de, acabou = false;
  const interrompida = () => acabou || id !== animVista || S !== quadro
    || S.view.x !== ultimo.x || S.view.y !== ultimo.y || S.view.zoom !== ultimo.zoom;
  const passo = t => {
    if (interrompida()) return;
    const u = Math.max(0, Math.min(1, (t - t0) / ms)), k = 1 - (1 - u) ** 3;
    // `ultimo` é uma cópia, não a própria vista: o arrasto da lousa muda S.view.x e .y no lugar, e com o mesmo objeto
    // nos dois a conferência acima nunca via a mexida (o voo seguia por cima do professor; achado no teste do T3, 30/11)
    S.view = { zoom: de.zoom + (alvo.zoom - de.zoom) * k, x: de.x + (alvo.x - de.x) * k, y: de.y + (alvo.y - de.y) * k };
    ultimo = { ...S.view };
    viewChanged();
    if (u < 1) requestAnimationFrame(passo); else acabou = true;
  };
  requestAnimationFrame(passo);
  setTimeout(() => {
    if (interrompida()) return;
    acabou = true;
    S.view = { zoom: alvo.zoom, x: alvo.x, y: alvo.y };
    ultimo = { ...S.view };
    viewChanged();
  }, ms + 150);
}
function ampliarAqui() {
  const r = lensRect(), f = W / r.w;   // a área escolhida passa a ocupar a tela inteira
  const a = toWorld(r.x, r.y), z = Math.min(ZOOM_MAX, S.view.zoom * f);
  zoomLens = { modo: 'ampliado', antes: { ...S.view } };
  setCursor();
  animarVista({ zoom: z, x: -a.x * z, y: -a.y * z });
  syncPresentBar();
}
// − e + da lupa: escolhendo, muda o retângulo; já ampliado, amplia mais ou menos em torno do centro da tela
function mudarLupa(dir) {
  if (!zoomLens) return;
  const i = LUPA_NIVEIS.indexOf(lupaX()), x = LUPA_NIVEIS[Math.max(0, Math.min(LUPA_NIVEIS.length - 1, i + dir))];
  cfg.lupaX = x; saveCfg();
  if (zoomLens.modo === 'ampliado' && zoomLens.antes) {
    const c = toWorld(W / 2, H / 2), z = Math.min(ZOOM_MAX, zoomLens.antes.zoom * x);
    animarVista({ zoom: z, x: W / 2 - c.x * z, y: H / 2 - c.y * z }, 200);
  }
  syncPresentBar(); requestRender(false);
}
// Esc fecha sempre a camada mais de cima, uma por vez (P68 item 10: com a lupa aberta, o Esc encerrava a
// apresentação). Devolve true se fechou alguma
function fecharCamadaDeCima() {
  if (!$('pop').hidden) { hidePop(); return true; }
  if (zoomLens) { if (zoomLens.modo === 'ampliado') sairZoomLens(); else toggleZoomLens(); return true; }
  if (!$('pagesPanel').hidden) { togglePagesPanel(false); return true; }
  let fechou = true;
  if (calcOpen()) closeCalc();
  else if (timerOpen()) toggleTimer();
  else if (clockOpen()) toggleClock();
  else if (spot) spotOff();
  else if (curtain) curtain = null;
  else if (esquadro || protractor) { esquadro = null; protractor = null; }
  else if (present && tool === 'laser') setTool(cfg.lastPen || 'pen0');
  else fechou = false;
  if (fechou) { requestRender(false); syncTeachBar(); syncPresentBar(); }
  return fechou;
}
function sairZoomLens() {
  const antes = zoomLens?.antes;
  zoomLens = null;
  if (antes) animarVista(antes);
  syncPresentBar(); requestRender(false);
}
function drawZoomLens() {
  if (zoomLens?.modo !== 'escolher' || !hover) return;
  const r = lensRect(), g = octx;
  g.save();
  g.fillStyle = 'rgba(0,0,0,.35)';
  g.beginPath(); g.rect(0, 0, W, H); g.rect(r.x, r.y, r.w, r.h); g.fill('evenodd');
  g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeRect(r.x, r.y, r.w, r.h);
  g.strokeStyle = '#0f6cbd'; g.lineWidth = 1.5; g.strokeRect(r.x, r.y, r.w, r.h);
  g.restore();
}

// cor e espessura juntas na apresentação (antes, dois botões; P64 e): valem para a caneta (e as formas, que usam a
// caneta) ou para o marca-texto ativo, que também escolhe a intensidade
function larguraAlvo() { return isPen(tool) || isHl(tool) ? tool : (cfg.lastPen || 'pen0'); }
function espessuraDaCor(anchor, t) {
  const c = cfg.tools[t], cor = inkShown(c.color) === '#ffffff' ? '#ccc' : inkShown(c.color);
  showPop(anchor, `<div class="esp-cor"><small>${esc(corNome(c.color).startsWith('#') ? 'Espessura' : 'Espessura do ' + corNome(c.color).toLowerCase())}</small>
    <div class="esp-bolas">${PEN_WIDTHS.map(w => `<button class="${w === c.width ? 'on' : ''}" data-w="${w}" title="${String(w).replace('.', ',')} px"><i style="width:${Math.round(4 + w * 2.2)}px;height:${Math.round(4 + w * 2.2)}px;background:${cor}"></i></button>`).join('')}</div></div>`, p => {
    p.querySelectorAll('[data-w]').forEach(b => b.onclick = () => { c.width = +b.dataset.w; saveCfg(); syncPresentBar(); requestRender(false); hidePop(); });
  }, 'above');
}
function presentColorPop(anchor) {
  const t = larguraAlvo(), c = cfg.tools[t], hl = isHl(t), pal = hl ? HL_PALETTE : PALETTE, list = hl ? HL_WIDTHS : PEN_WIDTHS;
  const cor = inkShown(c.color) === '#ffffff' ? '#ccc' : inkShown(c.color), bola = w => Math.round(Math.min(34, 4 + w * (hl ? 0.33 : 2.4)));
  showPop(anchor, `<h4>Cor${hl ? ' do marca-texto' : ''}</h4>
    <div class="swatches">${pal.map(x => `<button class="sw${x === c.color ? ' on' : ''}" data-c="${x}" style="background:${x}" title="${corNome(x)}" aria-label="${corNome(x)}"></button>`).join('')}</div>
    <h4>Espessura <small>([ e ] também mudam)</small></h4>
    <div class="widths wd-g">${list.map(w => `<button class="wd${w === c.width ? ' on' : ''}" data-w="${w}" title="${String(w).replace('.', ',')} px"><i style="width:${bola(w)}px;height:${bola(w)}px;background:${cor}"></i></button>`).join('')}</div>
    ${hl ? `<h4>Intensidade <small>(Shift: traço reto)</small></h4><div class="seg intens">${INTENSIDADES.map(([v, n]) => `<button data-op="${v}" class="${v === opacidade(c.op) ? 'on' : ''}">${n}</button>`).join('')}</div>` : ''}`, p => {
    const marca = (sel, x) => p.querySelectorAll(sel).forEach(y => y.classList.toggle('on', y === x));
    p.querySelectorAll('[data-c]').forEach(x => x.onclick = () => { c.color = x.dataset.c; saveCfg(); if (tool !== 'shape') setTool(t); syncPresentBar(); marca('[data-c]', x); });
    p.querySelectorAll('[data-w]').forEach(x => x.onclick = () => { c.width = +x.dataset.w; saveCfg(); syncPresentBar(); requestRender(false); marca('[data-w]', x); });
    p.querySelectorAll('[data-op]').forEach(x => x.onclick = () => { c.op = +x.dataset.op; saveCfg(); marca('[data-op]', x); });
  }, 'above');
}
// revelar na hora (P61 A): um toque mostra o próximo escondido, na ordem em que foram escondidos; Ctrl+Z desfaz
function revelar() {
  if (!S) return;
  // só o que está na tela: revelar a resposta de um slide que a turma ainda não viu não mudaria nada à vista
  const a = toWorld(0, 0), b = toWorld(W, H);
  // e só o que aparece ao revelar: o do rascunho oculto continuaria invisível, e o R parecia não fazer nada (Ordem 25)
  const naTela = it => { if (it.camada === 'rascunho' && S.board.rascunhoOculto) return false;
    const c = R.bbox(it); return c.x < b.x && c.x + c.w > a.x && c.y < b.y && c.y + c.h > a.y; };
  const r = revelarProximo(S.items, naTela);
  if (!r) return toast(quantosEscondidos(S.items) ? 'Nada escondido nesta tela' : 'Nada escondido para revelar');
  commit(r.items);
}
function syncRevelar() {
  const n = S ? quantosEscondidos(S.items) : 0;
  if (!n) verEscondidos = false;
  for (const id of ['tRevelar', 'ppRevelar']) {
    const b = $(id);
    if (!b) continue;
    b.hidden = !n;
    b.querySelector('b').textContent = `Revelar (${n})`;
  }
  const v = $('tRevelarVer');
  if (v) { v.hidden = !n; v.classList.toggle('on', verEscondidos); }
  syncParadas();
}
// roteiro de paradas (P61 B): ◀ ▶ levam a vista, com animação, à imagem anterior ou seguinte em ordem de leitura;
// chegar a uma escondida até a aula a revela (uma tecla só para conduzir a aula)
let paradaAtual = -1;
function irParada(passo) {
  if (!S) return;
  const lista = paradas(S.items);
  if (!lista.length) return;
  const base = paradaAtual < 0 || paradaAtual >= lista.length ? (passo > 0 ? -1 : lista.length) : paradaAtual;
  paradaAtual = Math.max(0, Math.min(lista.length - 1, base + passo));
  const it = lista[paradaAtual];
  if (it.revelar != null) commit(revelarItem(S.items, it.id));
  animarVista(vistaDaCaixa(R.bbox(it), W, H));
  syncParadas();
}
// D14 (26/11/2026): "Parada 5 de 11" confundia ("por que marca sozinho?"). O nome agora diz o que é, "Imagem 5 de 11", e o
// botão só aparece com 2 imagens ou mais (com uma só, não há para onde ir)
function syncParadas() {
  const box = $('zParadas');
  if (!box) return;
  const n = S ? paradas(S.items).length : 0;
  box.hidden = n < 2;
  if (n >= 2) $('zParLbl').textContent = paradaAtual >= 0 && paradaAtual < n ? `Imagem ${paradaAtual + 1} de ${n}` : `${n} imagens`;
}

// ================= marcadores (P65): fitinhas de livro na borda, cartão de marcar e voo até o ponto =================
let gruposMarcadores = [];   // os grupos de todos os quadros (vêm do servidor ao abrir o cartão)
const marcadoresDoQuadro = () => S?.board.marcadores || [];
function syncFitas() {
  syncMarcarBtn();   // o "Marcar" da apresentação vira "Desmarcar" no slide marcado (A2)
  const box = $('fitas');
  if (!box) return;
  const ms = marcadoresDoQuadro();
  box.hidden = !S || !ms.length || present;   // na apresentação, a turma vê a tela: fitinhas escondidas
  if (box.hidden) { box.innerHTML = ''; return; }
  // à esquerda da barra do professor quando ela está na borda direita (antes, as fitas ficavam por cima dela)
  const tb = $('teachbar'), rt = tb && !tb.hidden ? tb.getBoundingClientRect() : null;
  box.style.right = rt && rt.width && rt.right > innerWidth - 24 ? Math.round(innerWidth - rt.left + 6) + 'px' : '';
  // a altura conta o quadro inteiro: as páginas todas, ou tudo o que está desenhado no quadro infinito
  const L = S.board.layout, pags = PG.isPages(S.board), caixa = pags ? { y: 0, h: L.count * (L.h + L.gap) - L.gap } : R.unionBox(S.items);
  const porId = new Map(ms.map(m => [m.id, m]));
  // uma fita por página (ou por pontos muito perto), com o número quando há mais de um: antes, 4 marcadores na mesma
  // página ficavam um em cima do outro (retorno da aula de 04/11/2026)
  box.innerHTML = MK.fitasAgrupadas(ms, caixa, box.clientHeight, pags ? L.h + L.gap : 0).map(({ ids, y }) => {
    const m = porId.get(ids[0]), n = ids.length, pg = m.pagina || (pags ? Math.floor(m.cy / (L.h + L.gap)) + 1 : null);
    const nome = n > 1 ? `${pg ? `Página ${pg}: ` : ''}${n} marcadores` : m.nome + (m.grupoNome ? ' · ' + m.grupoNome : '');
    return `<button class="fita${n > 1 ? ' varios' : ''}" data-ids="${esc(ids.join(' '))}" style="top:${y}px;--c:${esc(m.cor || '#0f6cbd')}" aria-label="${esc(nome)}"
      title="${esc(n > 1 ? ids.map(i => porId.get(i).nome).join(', ') : nome)}"><span class="fita-nome">${esc(nome)}</span>${n > 1 ? `<span class="fita-n">${n}</span>` : ''}</button>`;
  }).join('');
  box.querySelectorAll('[data-ids]').forEach(b => b.onclick = () => {
    const ids = b.dataset.ids.split(' ');
    if (ids.length === 1) return voarAoMarcador(ids[0]);
    listaDeMarcadores(b, { so: ids, onde: 'left' });
  });
}
// A1 do pacote 1.18 (P66): na apresentação, o salto por um marcador guarda o slide de onde saiu, e "↩ Voltar ao slide N"
// leva de volta, como o voltar do navegador (de A para B, voltar leva a A e depois à origem). Mudar de página à mão
// (setas, seletor, N) esvazia a pilha
function syncVoltar() {
  const b = $('ppVoltar'), n = present ? pilhaVoltar.at(-1) : undefined;
  if (!b) return;
  b.hidden = n === undefined;
  if (n !== undefined) { b.querySelector('b').textContent = `Voltar ao slide ${n + 1}`; b.title = `Voltar ao slide ${n + 1}, de onde saiu pelo marcador`; }
}
function voltarSlide() {
  const n = pilhaVoltar.pop();
  if (n === undefined) return;
  voltando = true;
  try { goToPage(n, true); } finally { voltando = false; }
  syncVoltar();
}
// A2 (P68 item 6): os marcadores do slide que está na tela; com algum, o "Marcar" da apresentação vira "Desmarcar"
function marcadoresDaPagina() {
  if (!S?.view || !PG.isPages(S.board)) return [];
  const L = S.board.layout, p = curPage();
  return marcadoresDoQuadro().filter(m => PG.pageIndexAt(L, m.cy) === p);
}
function syncMarcarBtn() {
  const b = $('ppMarcar');
  if (!b || !S?.view) return;   // o quadro ainda abrindo (o resize do openBoard chama as fitas antes da vista)
  const n = marcadoresDaPagina().length;
  b.querySelector('b').textContent = n ? 'Desmarcar' : 'Marcar';
  b.title = n ? (n === 1 ? 'Tirar o marcador deste slide' : `Tirar um dos ${n} marcadores deste slide`) : 'Marcar este slide com um toque (Ctrl+M abre o nome e o grupo)';
  b.classList.toggle('on', !!n);
}
function desmarcar(lista) {
  const quadro = S.id, nomes = lista.length === 1 ? lista[0].nome : `${lista.length} marcadores`;
  mudarMarcadoresDaLista({ apagar: lista.map(m => ({ quadro, id: m.id })) }, `Desmarcado: ${nomes}`,
    { label: 'Desfazer', fn: () => S?.id === quadro && mudarMarcadoresDaLista({ novos: lista.map(m => ({ quadro, marcador: m })) }, `Marcador de volta: ${nomes}`) });
}
// "Marcar" da apresentação: um toque marca o slide (nome sugerido, último grupo usado), sem perguntar nada (A1)
async function marcarOuDesmarcar() {
  if (!S) return;
  const aqui = marcadoresDaPagina(), b = $('ppMarcar');
  if (aqui.length === 1) return desmarcar(aqui);
  if (aqui.length > 1) return showPop(b, `<h4>Desmarcar</h4><div class="menu">${aqui.map(m => `<button data-id="${esc(m.id)}">${ICON.fita} ${esc(m.nome)}</button>`).join('')}
    <button data-a="todos" class="danger">${ICON.trash} Todos deste slide</button></div>`, p => {
    p.querySelectorAll('[data-id]').forEach(x => x.onclick = () => { hidePop(); desmarcar(aqui.filter(m => m.id === x.dataset.id)); });
    p.querySelector('[data-a="todos"]').onclick = () => { hidePop(); desmarcar(aqui); };
  }, 'above');
  const pagina = PG.isPages(S.board) ? curPage() + 1 : null;
  const grupo = gruposMarcadores.find(g => g.id === cfg.ultimoGrupoMarcador) || null;
  await criarMarcador(MK.nomeSugerido(pagina, marcadoresDoQuadro().length), grupo, pagina);
}
function voarAoMarcador(id) {
  const m = marcadoresDoQuadro().find(x => x.id === id);
  if (!m) return;
  if (present && PG.isPages(S.board)) {
    // na apresentação, o salto é de uma vez (como as setas), para o enquadramento guardado no marcador (P65), e guarda
    // o slide de onde saiu (A1)
    const de = curPage(), para = PG.pageIndexAt(S.board.layout, m.cy);
    if (para !== de) { pilhaVoltar.push(de); if (pilhaVoltar.length > 30) pilhaVoltar.shift(); }
    animVista++;
    S.view = MK.vistaDoMarcador(m, W, H);
    viewChanged();
    syncVoltar();
    return;
  }
  animarVista(MK.vistaDoMarcador(m, W, H), MK.VOO_MS);
  const f = [...$('fitas').querySelectorAll('[data-ids]')].find(x => x.dataset.ids.split(' ').includes(id));
  if (f) { f.classList.remove('brilho'); void f.offsetWidth; f.classList.add('brilho'); }
}
// aberto pela galeria (aba Marcadores): o quadro inteiro primeiro e, logo depois, o voo até o ponto
export function irParaMarcador(id) {
  if (!S) return;
  const m = marcadoresDoQuadro().find(x => x.id === id);
  if (!m) return toast('Este marcador não está mais neste quadro');
  const caixa = R.unionBox([...S.items, { type: 'shape', kind: 'rect', x1: m.cx - m.w / 2, y1: m.cy, x2: m.cx + m.w / 2, y2: m.cy, width: 0 }]);
  // animVista++: o enquadramento de 250 ms depois de abrir (fim da apresentação) não troca o quadro inteiro pela
  // página do meio antes de o voo começar (T3: com o PC lento, o voo saía do slide 98 em vez do quadro inteiro)
  if (caixa) { animVista++; S.view = vistaDaCaixa(caixa, W, H, 0.06); viewChanged(); }
  setTimeout(() => voarAoMarcador(id), 120);
}
function marcadoresRecebidos(lista) {
  if (!S || !Array.isArray(lista)) return;
  S.board.marcadores = lista;
  syncFitas();
}
// páginas inseridas ou excluídas: os marcadores seguem o conteúdo (provas da 1.17.0, D1). Chamar logo depois do
// commit da operação: a mudança fica na mesma entrada do desfazer. Devolve quantos marcadores saíram
function marcadoresSeguem(novoY) {
  const L = S.board.layout, mk = MK.seguirPaginas(marcadoresDoQuadro(), novoY, L.h + L.gap);
  if (!mk.antes.length) return 0;
  const topo = undoStack[undoStack.length - 1];
  if (topo) topo.mk = mk;
  trocarMarcadores(mk.antes, mk.depois);
  return mk.antes.length - mk.depois.length;
}
// os pedidos dos marcadores vão em fila, um depois do outro: com o servidor lento, o segundo chegava antes do primeiro
// e o marcador parava na página errada, ou um Ctrl+Z logo depois de excluir perdia o marcador (Ordem 25). Só a resposta
// do último da fila atualiza a tela: a de um anterior traria de volta o estado de antes das mudanças seguintes
let filaMarcadores = Promise.resolve(), naFilaMarcadores = 0;
function marcadoresNaFila(quadro, pedido) {
  naFilaMarcadores++;
  const p = filaMarcadores.then(() => mudarMarcadores(pedido));
  filaMarcadores = p.catch(() => {});
  return p.then(r => {
    const v = r.versoes?.[quadro];
    if (naFilaMarcadores === 1 && S?.id === quadro && !(v < (S.board._mkv || 0))) {
      if (v != null) S.board._mkv = v;
      marcadoresRecebidos(r.marcadores.filter(x => x.quadro === quadro).map(({ quadro: _q, titulo: _t, pasta: _p, ...x }) => x));
    }
    return r;
  }).finally(() => naFilaMarcadores--);
}
// leva os marcadores `de` a ficarem como `para`: já na tela e, em seguida, no arquivo
function trocarMarcadores(de, para) {
  const quadro = S.id, sai = new Set(de.map(m => m.id)), pedido = MK.pedidoDeMudanca(quadro, de, para);
  S.board.marcadores = [...marcadoresDoQuadro().filter(m => !sai.has(m.id)), ...para];
  syncFitas();
  if (!Object.keys(pedido).length) return;
  marcadoresNaFila(quadro, pedido).catch(e => toast('Os marcadores não acompanharam as páginas: ' + e.message, 'grave'));
}
// cartão de marcar: nome sugerido, grupos em bolinhas de cor, Enter confirma
async function abrirMarcar(anchor) {
  if (!S) return;
  try { gruposMarcadores = (await listarMarcadores()).grupos; } catch {}
  const pagina = PG.isPages(S.board) ? curPage() + 1 : null, ms = marcadoresDoQuadro();
  const ultimo = cfg.ultimoGrupoMarcador;
  let grupo = gruposMarcadores.find(g => g.id === ultimo) || null;
  showPop(anchor, `<div class="mk-cartao"><h4>${ICON.fita} Novo marcador</h4>
    <input class="mk-nome" maxlength="120" value="${esc(MK.nomeSugerido(pagina, ms.length))}" aria-label="Nome do marcador">
    <div class="mk-rot">Grupo</div><div class="mk-grupos"></div>
    <div class="mk-rot">${pagina ? `Página ${pagina} · ` : ''}o enquadramento de agora fica guardado</div>
    <div class="mk-acoes"><button class="btn" data-a="nao">Cancelar</button><button class="btn primary" data-a="ok">Marcar <kbd>Enter</kbd></button></div></div>`, p => {
    const nome = p.querySelector('.mk-nome'), lugar = p.querySelector('.mk-grupos');
    const desenhaGrupos = () => {
      lugar.innerHTML = gruposMarcadores.map(g => `<button class="mk-chip${grupo?.id === g.id ? ' on' : ''}" data-g="${esc(g.id)}"><i style="background:${esc(g.cor)}"></i>${esc(g.nome)}</button>`).join('')
        + `<button class="mk-chip" data-g="+">${ICON.plus} Novo grupo</button>`;
      lugar.querySelectorAll('[data-g]').forEach(b => b.onclick = () => {
        if (b.dataset.g !== '+') { grupo = grupo?.id === b.dataset.g ? null : gruposMarcadores.find(g => g.id === b.dataset.g); return desenhaGrupos(); }
        b.outerHTML = `<input class="mk-novo" maxlength="60" placeholder="Nome do grupo" aria-label="Nome do grupo novo">`;
        const ent = lugar.querySelector('.mk-novo'); ent.focus();
        ent.onkeydown = e => {
          if (e.key !== 'Enter' || !ent.value.trim()) return;
          e.preventDefault(); e.stopPropagation();
          grupo = { id: 'g' + newId(), nome: ent.value.trim().slice(0, 60), cor: MK.CORES_GRUPO[gruposMarcadores.length % MK.CORES_GRUPO.length], ordem: gruposMarcadores.length + 1 };
          gruposMarcadores = [...gruposMarcadores, grupo]; desenhaGrupos(); nome.focus();
        };
      });
    };
    desenhaGrupos();
    nome.focus(); nome.select();
    const confirmar = () => criarMarcador(nome.value, grupo, pagina);
    nome.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); confirmar(); } };
    p.querySelector('[data-a="ok"]').onclick = confirmar;
    p.querySelector('[data-a="nao"]').onclick = () => hidePop();
  }, present ? 'above' : undefined);
}
async function criarMarcador(nome, grupo, pagina) {
  const quadro = S.id, ponto = MK.pontoDaVista(S.view, W, H), agora = Date.now();
  const m = { id: 'mk' + newId(), nome: (nome || '').trim() || 'Marcador', ...ponto, criado: agora, ordem: agora, ...(pagina ? { pagina } : {}),
    ...(grupo ? { grupo: grupo.id, grupoNome: grupo.nome, cor: grupo.cor } : {}) };
  hidePop();
  try {
    // miniatura do ponto (240 x 135), guardada como imagem comum: não incha o quadro
    const h = ponto.w * H / W, c = R.renderToCanvas({ ...S.board, items: visiveis() }, { fit: { w: 240, h: 135 }, pad: 0, box: { x: ponto.cx - ponto.w / 2, y: ponto.cy - h / 2, w: ponto.w, h } });
    m.mini = await uploadAsset((await c).toDataURL('image/png'));
  } catch {}
  try {
    if (grupo) cfg.ultimoGrupoMarcador = grupo.id, saveCfg();
    const novoGrupo = grupo && !gruposMarcadores.slice(0, -1).some(g => g.id === grupo.id) ? { gruposMudar: [grupo] } : {};
    const r = await marcadoresNaFila(quadro, { novos: [{ quadro, marcador: m }], ...novoGrupo });
    // só diz "Marcado" se o marcador voltou na lista gravada (Ordem 21: o servidor podia descartar sem erro)
    toast(r.marcadores.some(x => x.quadro === quadro && x.id === m.id) ? `Marcado: ${m.nome}` : 'Não consegui gravar o marcador');
  } catch (e) { toast(e.message); }
}
// na apresentação: a lista dos marcadores deste quadro, para pular até um (as fitinhas ficam escondidas da turma)
// Lista dos marcadores do quadro, por grupo (1.17.3, retorno da aula de 04/11/2026): tocar no nome leva até ele; a alça
// ⠿ arrasta (mouse, caneta ou dedo: eventos de ponteiro, não o arrastar do HTML, que não funciona com caneta e toque)
// para outra posição ou outro grupo; o ⋮ faz o mesmo sem arrastar e muda o lugar no quadro. Tudo vai por
// /api/marcadores, na fila e com a versão dos marcadores (_mkv). `so`: só estes (a fita de uma página com vários).
let listaAberta = null;   // { anchor, opc } da lista na tela, para abrir de novo depois de uma mudança
async function listaDeMarcadores(anchor, opc = {}) {
  if (!S) return;
  const quadro = S.id;
  let todos = { marcadores: [], grupos: gruposMarcadores };
  try { todos = await listarMarcadores(); gruposMarcadores = todos.grupos; } catch {}
  if (S?.id !== quadro) return;
  const ms = marcadoresDoQuadro().filter(m => !opc.so || opc.so.includes(m.id));
  if (!ms.length) return toast('Este quadro não tem marcadores. Marcar (Ctrl+M) guarda o ponto de agora.');
  const grupos = [...gruposMarcadores].sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0));
  const comQuadro = todos.marcadores.length ? todos.marcadores : ms.map(m => ({ ...m, quadro }));
  const secoes = [...grupos.map(g => ({ g, lista: MK.doGrupo(ms, g.id, grupos) })), { g: null, lista: MK.doGrupo(ms, null, grupos) }]
    .filter(s => s.lista.length || (!opc.so && s.g));
  const linha = m => `<div class="mkl-linha" data-mk="${esc(m.id)}"><span class="mk-alca" title="Arraste para mudar a posição ou o grupo">⠿</span>
    <i style="background:${esc(m.cor || '#8a8886')}"></i><button class="mk-ir" title="Ir até este marcador">${esc(m.nome)}</button>
    ${m.pagina ? `<small>pág. ${m.pagina}</small>` : ''}<button class="mk-mais" title="Mover, mudar de lugar, renomear ou apagar" aria-label="Mais opções">⋮</button></div>`;
  listaAberta = { anchor, opc };
  const p = showPop(anchor, `<div class="mk-lista2"><div class="mk-cab">${opc.so ? `${ms.length} marcadores aqui` : 'Marcadores deste quadro'}</div>
    <small class="mkl-dica">Arraste pela alça ⠿ (mouse, caneta ou dedo), ou use ⋮</small>
    ${secoes.map(({ g, lista }) => `<div class="mk-sec" data-g="${esc(g?.id || '')}"><div class="mk-sec-t" style="color:${esc(g?.cor || '#616161')}">${esc(g?.nome || 'Sem grupo')}</div>
      ${lista.map(linha).join('') || '<div class="mkl-vazio">Solte aqui</div>'}</div>`).join('')}
    ${opc.so ? '<button class="btn mk-todos">Ver todos os marcadores</button>' : ''}</div>`, p => {
    const doId = id => ms.find(m => m.id === id);
    p.querySelectorAll('.mkl-linha').forEach(l => {
      const m = doId(l.dataset.mk);
      l.querySelector('.mk-ir').onclick = () => { hidePop(); listaAberta = null; voarAoMarcador(m.id); };
      l.querySelector('.mk-mais').onclick = () => menuDoMarcador(l.querySelector('.mk-mais'), m, comQuadro, grupos);
      l.querySelector('.mk-alca').addEventListener('pointerdown', e => arrastarMarcador(e, l, m, comQuadro, grupos, p));
    });
    p.querySelector('.mk-todos')?.addEventListener('click', () => { hidePop(); listaDeMarcadores(anchor); });
  }, opc.onde || 'above');
  if (!p) listaAberta = null;
}
async function mudarMarcadoresDaLista(pedido, msg, acao = null) {
  if (!S) return;
  try {
    await marcadoresNaFila(S.id, pedido);
    if (msg) toast(msg, 'comum', acao);   // com Desfazer, vira 'botao' (D8: 3 s ou 5 s; some também ao continuar)
    if (listaAberta) {
      // as fitas foram refeitas com a lista nova: a lista abre de novo junto da fita dos mesmos marcadores
      let { anchor, opc } = listaAberta;
      if (!document.body.contains(anchor)) anchor = (opc.so && [...$('fitas').querySelectorAll('[data-ids]')].find(f => f.dataset.ids.split(' ').some(i => opc.so.includes(i)))) || (present ? $('ppMarcadores') : null);
      hidePop(); listaAberta = null;
      if (anchor) listaDeMarcadores(anchor, opc.so ? { ...opc, so: null } : opc);
    }
  } catch (e) { toast(e.message, 'grave'); }
}
function arrastarMarcador(e, linha, m, comQuadro, grupos, pop) {
  e.preventDefault(); e.stopPropagation();
  const alca = e.currentTarget;
  try { alca.setPointerCapture(e.pointerId); } catch {}
  const r = linha.getBoundingClientRect(), fantasma = linha.cloneNode(true);
  fantasma.className = 'mkl-linha mk-fantasma'; fantasma.style.width = r.width + 'px';
  document.body.appendChild(fantasma);
  linha.classList.add('mk-saiu');
  const marca = document.createElement('div'); marca.className = 'mk-entra';
  let destino = null;
  const move = ev => {
    fantasma.style.left = r.left + 'px'; fantasma.style.top = (ev.clientY - r.height / 2) + 'px';
    const sob = document.elementFromPoint(r.left + r.width / 2, ev.clientY), sec = sob?.closest?.('.mk-sec');
    if (!sec || !pop.contains(sec)) { marca.remove(); destino = null; return; }
    const linhas = [...sec.querySelectorAll('.mkl-linha:not(.mk-saiu)')];
    const antes = linhas.find(x => { const b = x.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; }) || null;
    sec.insertBefore(marca, antes || null);
    destino = { g: sec.dataset.g || null, alvo: antes?.dataset.mk || null };
  };
  // Esc no meio do arraste cancela só o arraste: não fecha a lista nem sai da apresentação (revisão da 1.17.3-rc.1, achado 4)
  const esc = ev => { if (ev.key !== 'Escape') return; ev.preventDefault(); ev.stopImmediatePropagation(); fim({ type: 'cancelado' }); };
  const fim = ev => {
    alca.removeEventListener('pointermove', move); alca.removeEventListener('pointerup', fim); alca.removeEventListener('pointercancel', fim);
    removeEventListener('keydown', esc, true);
    try { alca.releasePointerCapture(e.pointerId); } catch {}
    fantasma.remove(); marca.remove(); linha.classList.remove('mk-saiu');
    if (ev.type !== 'pointerup' || !destino) return;
    const alvo = destino.alvo ? comQuadro.find(x => x.id === destino.alvo && x.quadro === S.id) : null;
    const arr = comQuadro.find(x => x.id === m.id && x.quadro === S.id) || { ...m, quadro: S.id };
    mudarMarcadoresDaLista({ alterar: MK.soltar(comQuadro, arr, destino.g, alvo, grupos) });
  };
  move(e);
  alca.addEventListener('pointermove', move); alca.addEventListener('pointerup', fim); alca.addEventListener('pointercancel', fim);
  addEventListener('keydown', esc, true);
}
function menuDoMarcador(anchor, m, comQuadro, grupos) {
  const quadro = S.id, arr = comQuadro.find(x => x.id === m.id && x.quadro === quadro) || { ...m, quadro };
  const doMeuGrupo = MK.doGrupo(marcadoresDoQuadro(), m.grupo && grupos.some(g => g.id === m.grupo) ? m.grupo : null, grupos);
  const k = doMeuGrupo.findIndex(x => x.id === m.id), noTodo = id => comQuadro.find(x => x.id === id && x.quadro === quadro);
  const grupoAtual = m.grupo && grupos.some(g => g.id === m.grupo) ? m.grupo : null;
  showPop(anchor, `<div class="menu">
      <button data-a="grupo">Mover para o grupo… ›</button>
      <button data-a="sobe" ${k <= 0 ? 'disabled' : ''}>Subir na lista</button>
      <button data-a="desce" ${k < 0 || k >= doMeuGrupo.length - 1 ? 'disabled' : ''}>Descer na lista</button>
      <button data-a="lugar">Mudar de lugar no quadro</button>
      <button data-a="nome">Renomear</button>
      <button data-a="apagar" class="danger">Apagar</button></div>`, p => {
    p.querySelector('[data-a="grupo"]').onclick = () => hidePop() || showPop(anchor, `<div class="menu">${grupos.map(g => `<button data-g="${esc(g.id)}" class="${g.id === grupoAtual ? 'on' : ''}"><i class="mk-bola" style="background:${esc(g.cor)}"></i> ${esc(g.nome)}</button>`).join('')}
        <button data-g="" class="${grupoAtual ? '' : 'on'}">Sem grupo</button><button data-g="+">${ICON.plus} Grupo novo…</button></div>`, q => {
      q.querySelectorAll('[data-g]').forEach(b => b.onclick = async () => {
        let gs = grupos, gid = b.dataset.g || null, extra = {};
        if (gid === '+') {
          hidePop();
          const nome = (await askText('Nome do grupo novo'))?.trim();
          if (!nome) return;
          const g = { id: 'g' + newId(), nome: nome.slice(0, 60), cor: MK.CORES_GRUPO[grupos.length % MK.CORES_GRUPO.length], ordem: grupos.length + 1 };
          gs = [...grupos, g]; gid = g.id; extra = { gruposMudar: [g] };   // só o novo: a lista inteira apagava grupos de outra janela (D6)
        }
        hidePop();
        mudarMarcadoresDaLista({ ...extra, alterar: MK.soltar(comQuadro, arr, gid, null, gs) }, `“${m.nome}” em ${gid ? gs.find(g => g.id === gid).nome : 'Sem grupo'}`);
      });
    }, 'left');
    p.querySelector('[data-a="sobe"]').onclick = () => { hidePop(); mudarMarcadoresDaLista({ alterar: MK.soltar(comQuadro, arr, grupoAtual, noTodo(doMeuGrupo[k - 1].id), grupos) }); };
    p.querySelector('[data-a="desce"]').onclick = () => { hidePop(); const depois = doMeuGrupo[k + 2];
      mudarMarcadoresDaLista({ alterar: MK.soltar(comQuadro, arr, grupoAtual, depois ? noTodo(depois.id) : null, grupos) }); };
    p.querySelector('[data-a="lugar"]').onclick = () => {
      hidePop(); listaAberta = null; movendoMarcador = { m, quadro, ate: Date.now() + 60000 };
      toast(`Toque no ponto novo do quadro para “${m.nome}” (Esc cancela)`, 'andamento');
    };
    p.querySelector('[data-a="nome"]').onclick = async () => {
      hidePop();
      const nome = (await askText('Nome do marcador', m.nome))?.trim();
      if (nome && nome !== m.nome) mudarMarcadoresDaLista({ alterar: [{ quadro, id: m.id, nome }] });
    };
    // apagar com "Desfazer" (revisão da 1.17.3-rc.1, achado 2): um toque errado com caneta ou dedo não perde o marcador
    p.querySelector('[data-a="apagar"]').onclick = () => {
      hidePop();
      const { quadro: _q, titulo: _t, pasta: _p, ...original } = m;
      mudarMarcadoresDaLista({ apagar: [{ quadro, id: m.id }] }, `Marcador apagado: ${m.nome}`,
        { label: 'Desfazer', fn: () => S?.id === quadro && mudarMarcadoresDaLista({ novos: [{ quadro, marcador: original }] }, `Marcador de volta: ${m.nome}`) });
    };
  }, 'left');
}
// "Mudar de lugar no quadro": o próximo toque no quadro é o ponto novo (o enquadramento guardado continua do mesmo
// tamanho); a página e o nome sugerido ("Página 3") acompanham
let movendoMarcador = null;
function soltarMarcadorAqui(e) {
  const { m } = movendoMarcador; movendoMarcador = null;
  const P = toWorld(e.clientX, e.clientY), dif = { cx: P.x, cy: P.y };
  if (PG.isPages(S.board)) {
    const L = S.board.layout, pg = Math.floor(P.y / (L.h + L.gap)) + 1;
    dif.pagina = pg;
    if (m.nome === `Página ${m.pagina}`) dif.nome = `Página ${pg}`;
  }
  $('toast').hidden = true;
  mudarMarcadoresDaLista({ alterar: [{ quadro: S.id, id: m.id, ...dif }] }, `“${dif.nome || m.nome}” mudou de lugar`);
}

// só para o professor preparar: onde estão os escondidos, em tracejado fraco (nunca na apresentação)
function contornoDosEscondidos() {
  octx.save();
  octx.strokeStyle = 'rgba(15,108,189,.55)'; octx.lineWidth = 1.5 / S.view.zoom; octx.setLineDash([6 / S.view.zoom, 5 / S.view.zoom]);
  for (const it of S.items) if (it.revelar != null) { const b = R.bbox(it); octx.strokeRect(b.x, b.y, b.w, b.h); }
  octx.restore();
}

// formas sempre à mão na apresentação, em três grupos com botão próprio (antes, um botão só com a última usada;
// P64 g): o toque usa a última forma do grupo; tocar de novo com ela ativa abre as outras do grupo
const GRUPOS_FORMAS = { ppSetas: ['arrow', 'arrow2', 'arrowd'], ppFormas: ['rect', 'ellipse', 'triangle', 'line', 'lined'], ppCotas: ['cota'] };
const nomeForma = k => DRAW_KINDS.find(d => d[0] === k)?.[1] || k;
function grupoDaForma(id) { const g = GRUPOS_FORMAS[id], k = cfg.formaDoGrupo?.[id]; return g.includes(k) ? k : g[0]; }
function presentShapeGroup(id) {
  const g = GRUPOS_FORMAS[id], atual = grupoDaForma(id);
  if (tool === 'shape' && shapeKind === atual && g.length > 1) return presentShapePop($(id), id);
  shapeKind = atual; setTool('shape'); syncPresentBar();
}
function presentShapePop(anchor, id) {
  showPop(anchor, `<div class="menu ppshapes">${GRUPOS_FORMAS[id].map(k => `<button data-k="${k}" class="${tool === 'shape' && shapeKind === k ? 'on' : ''}">${ICON[k]} ${nomeForma(k)}</button>`).join('')}</div>`, p => {
    p.querySelectorAll('[data-k]').forEach(x => x.onclick = () => {
      shapeKind = x.dataset.k; cfg.formaDoGrupo = { ...cfg.formaDoGrupo, [id]: shapeKind }; saveCfg();
      setTool('shape'); syncPresentBar(); hidePop();
    });
  }, 'above');
}

// F9 (pedido do professor, 10/12/2026): esconder a barra da apresentação, se ele quiser. Botão na própria barra, a
// alça embaixo para trazer de volta (mouse, caneta ou dedo) e a tecla Tab; a escolha fica guardada para a próxima
function ocultarBarraApres(on) {
  cfg.barraApresOculta = !!on; saveCfg();
  if (on) hidePop();   // um menu aberto pela barra ficaria solto na tela
  $('board').classList.toggle('barra-oculta', present && !!on);
  if (!on) syncPresentBar();
}
// modo aula: Tab esconde/mostra as barras (qualquer quadro)
function setClean(on) {
  $('board').classList.toggle('clean', on);
  if (on) toast('Modo aula: toque em "Mostrar barras" (canto de baixo) ou aperte Tab', 'comum');
}
function syncPresentBar() {
  document.querySelectorAll('#presentbar [data-pt]').forEach(x => {
    x.classList.toggle('active', x.dataset.pt === tool);
    const dot = x.querySelector('i');
    if (dot && cfg.tools[x.dataset.pt]) {
      dot.style.background = inkShown(cfg.tools[x.dataset.pt].color);
      // a bolinha mostra a espessura escolhida: maior ou menor (1.17.3)
      if (x.classList.contains('dot')) { const d = Math.round(Math.min(22, 9 + cfg.tools[x.dataset.pt].width * 1.1)); dot.style.width = dot.style.height = d + 'px'; }
    }
  });
  const c = $('ppColor')?.querySelector('i');
  if (c) c.style.setProperty('--c', inkShown(currentInk().color));
  // a bolinha da cor mostra também a espessura (cor e espessura no mesmo botão, P64 e)
  const wt = cfg.tools[larguraAlvo()];
  if (c && wt) { const d = Math.round(Math.min(28, 15 + wt.width * (isHl(larguraAlvo()) ? 0.12 : 1.1))); c.style.width = c.style.height = d + 'px'; }
  for (const id of Object.keys(GRUPOS_FORMAS)) {
    const b = $(id), k = grupoDaForma(id);
    if (!b) continue;
    if (b.dataset.k !== k) { b.dataset.k = k; b.querySelector('.ic').innerHTML = ICON[k] || ICON.arrow; }
    b.classList.toggle('active', tool === 'shape' && GRUPOS_FORMAS[id].includes(shapeKind));
  }
  document.querySelectorAll('.lupactl').forEach(x => { x.hidden = !zoomLens; x.querySelector('b').textContent = String(lupaX()).replace('.', ',') + 'x'; });
  $('ppInkShape')?.classList.toggle('on', !!cfg.inkShape);
  $('ppStrip')?.classList.toggle('on', !!zoomLens);
  $('zLens')?.classList.toggle('on', !!zoomLens);
  const isP = S && PG.isPages(S.board);
  document.querySelectorAll('#presentbar .pg-only').forEach(x => x.hidden = !isP);
}

// A3 (P68 item 3): tocar no número da página abre "Ir para": primeira, última, 10 para trás ou para a frente e o número
function irParaPagina(anchor) {
  if (!S || !PG.isPages(S.board)) return;
  const n = S.board.layout.count, c = curPage() + 1;
  showPop(anchor, `<h4>Ir para a página</h4>
    <div class="ir-pg"><input type="number" min="1" max="${n}" value="${c}" aria-label="Número da página"><span>de ${n}</span><button class="btn primary" data-a="ir">Ir</button></div>
    <div class="seg ir-saltos"><button data-p="1" title="Primeira página (Home)">⏮ 1</button><button data-d="-10" title="10 páginas para trás">−10</button>
    <button data-d="10" title="10 páginas para a frente">+10</button><button data-p="${n}" title="Última página (End)">${n} ⏭</button></div>`, p => {
    const ent = p.querySelector('input');
    const ir = k => { ent.blur(); hidePop(); goToPage(Math.max(1, Math.min(n, k)) - 1, present); };
    p.querySelector('[data-a="ir"]').onclick = () => ir(Math.round(+ent.value || c));
    ent.onkeydown = ev => { ev.stopPropagation(); if (ev.key === 'Enter') { ev.preventDefault(); ir(Math.round(+ent.value || c)); } else if (ev.key === 'Escape') hidePop(); };
    p.querySelectorAll('[data-p]').forEach(b => b.onclick = () => ir(+b.dataset.p));
    p.querySelectorAll('[data-d]').forEach(b => b.onclick = () => ir(c + +b.dataset.d));
    ent.focus(); ent.select();
  }, 'above');
}

function initPagesUI() {
  for (const id of ['pgLabel', 'ppLabel']) { const l = $(id); l.onclick = () => irParaPagina(l); l.title = 'Ir para uma página (primeira, última ou o número)'; l.setAttribute('role', 'button'); l.tabIndex = 0;
    l.onkeydown = ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); irParaPagina(l); } }; }
  $('pgPrev').onclick = () => goToPage(curPage() - 1);
  $('pgNext').onclick = () => goToPage(curPage() + 1);
  $('pgAdd').onclick = () => addBlankAfter();   // depois da atual, não no fim (P68 item 2: no 54, ia para o 190)
  $('pgNotas').onclick = () => toggleNotasPanel();
  $('notasFechar').onclick = () => toggleNotasPanel(false);
  $('notasTexto').oninput = () => { notaPendente = true; clearTimeout(notasTimer); notasTimer = setTimeout(gravarNotaJa, 700); };
  $('notasTexto').onblur = () => gravarNotaJa();
  $('ppNotas').onclick = () => abrirJanelaNotas(true);
  $('pgMore').onclick = () => pageMenu($('pgMore'));
  $('pgAll').onclick = () => togglePagesPanel($('pagesPanel').hidden);
  $('ppClose').onclick = () => togglePagesPanel(false);
  $('ppAdd').onclick = () => addBlankAfter();
  $('ppDel').onclick = () => deletePages([...panelSel]);
  $('bPresent').onclick = () => setPresent(true);
  $('slideFile').addEventListener('change', async e => {
    const fs = [...e.target.files]; e.target.value = '';
    if (!fs.length) return;
    // F4: imagens (uma ou várias) viram páginas novas; PDF e apresentação, um arquivo por vez, como antes
    const imagens = fs.filter(isImagem);
    if (imagens.length === fs.length) await importSlidesIntoBoard(null, imagens);
    else if (imagens.length) toast('Escolha só imagens, ou um PDF ou apresentação de cada vez.', 'grave');
    else await importSlidesIntoBoard(fs[0]);
  });
  $('ppPrev').onclick = () => goToPage(curPage() - 1, true);
  $('ppNext').onclick = () => goToPage(curPage() + 1, true);
  $('ppBlank').onclick = () => addBlankAfter();
  $('ppExit').onclick = () => setPresent(false);
  $('ppUndo').onclick = undo;
  $('ppColor').onclick = () => presentColorPop($('ppColor'));
  $('ppRevelar').onclick = () => revelar();
  $('tRevelar').onclick = () => revelar();
  $('tMarcar').onclick = () => abrirMarcar($('tMarcar'));
  $('ppMarcar').onclick = () => marcarOuDesmarcar();
  $('ppVoltar').onclick = () => voltarSlide();
  $('ppMarcadores').onclick = () => listaDeMarcadores($('ppMarcadores'));
  $('zParAnt').onclick = () => irParada(-1);
  $('zParProx').onclick = () => irParada(1);
  $('tRevelarVer').onclick = () => { verEscondidos = !verEscondidos; syncRevelar(); requestRender(false); };
  for (const id of Object.keys(GRUPOS_FORMAS)) $(id).onclick = () => presentShapeGroup(id);
  $('pgFit').onclick = () => enquadrarSlide();
  document.querySelectorAll('.lupactl [data-lupa]').forEach(x => x.onclick = () => mudarLupa(+x.dataset.lupa));
  $('ppInkShape').onclick = () => { cfg.inkShape = !cfg.inkShape; saveCfg(); syncToolbar(); toast(cfg.inkShape ? 'Tinta vira forma: ligado (traço quase reto vira reta)' : 'Tinta vira forma: desligado (desenho livre)'); };
  $('ppStrip').onclick = () => toggleZoomLens();
  $('ppOcultar').onclick = () => ocultarBarraApres(true);
  $('ppMostrar').onclick = () => ocultarBarraApres(false);
  // tocar de novo na bolinha da cor que já está ativa abre a espessura dela, logo acima (1.17.3, pedido do professor)
  document.querySelectorAll('#presentbar [data-pt]').forEach(x => x.onclick = () => {
    if (x.classList.contains('dot') && tool === x.dataset.pt) return espessuraDaCor(x, x.dataset.pt);
    setTool(x.dataset.pt); syncPresentBar();
  });
  // saiu da tela cheia na apresentação: com uma camada aberta por cima (lupa, cortina…), o Esc era para ela; fecha a
  // camada e continua apresentando (P68 item 10). Sem camada, encerra a apresentação, como antes
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && present) { if (fecharCamadaDeCima()) { resize(); syncPresentBar(); } else setPresent(false); }
    else resize();
    if (!document.fullscreenElement) navigator.keyboard?.unlock?.();
  });
}


// ================= ferramentas de professor =================
let protractor = null;   // {x, y, angle} transferidor (mundo)
let esquadro = null;     // {x, y, angle, tipo: '45' | '3060'} esquadro (mundo; x, y = canto reto)
let compassSt = null;    // {cx, cy, r} compasso aberto
let curtain = null;      // {y} cortina (tela)
let spot = null;         // {r, forma, escuro, el} holofote (com painel de ajuste)
let strip = null;        // lupa de escrita: {x, y, w, h} caixa no mundo

const TEACH_ITEMS = () => [
    ['strip', ICON.lupa, 'Lupa de escrita', 'escreva grande numa faixa; a letra cai pequena no quadro', 'Lupa'],
    ['protractor', ICON.half, 'Transferidor', 'arraste pelo corpo; gire com a roda do mouse', 'Transferidor'],
    ['esquadro', ICON.esquadro, 'Esquadro', 'arraste pelo corpo; gire pela bolinha da ponta; toque no ângulo para trocar entre 45° e 30°/60°', 'Esquadro'],
    ['compass', ICON.rotate, 'Compasso', '1º arraste: raio · 2º arraste: desenha o arco', 'Compasso'],
    ['curtain', ICON.cortina, 'Cortina', 'esconde a parte de baixo; arraste a alça para revelar', 'Cortina'],
    ['spot', ICON.spotlight, 'Holofote', 'escurece tudo menos em volta do ponteiro; tamanho, formato e escurecimento ajustáveis', 'Holofote'],
    ['calc', ICON.calc, 'Calculadora', 'conta rápida, em graus ou radianos; o resultado pode ir para o quadro', 'Calculadora'],
    ['timer', ICON.timer, 'Cronômetro', 'contagem regressiva com aviso sonoro; dá para digitar o tempo', 'Cronômetro'],
    ['clock', ICON.clock, 'Relógio e calendário', 'hora do computador e calendário do mês; o calendário pode ir para o quadro', 'Relógio'],
    ['plot', ICON.fx, 'Plotar função', 'digite uma função ou escolha um modelo; a curva sai com os eixos', 'Função'],
    ['formula', ICON.formula, 'Fórmula (LaTeX)', 'equações nítidas: \\frac{a}{b}, x^2, \\Delta H', 'Fórmula'],
    ['ocr', ICON.ocr, 'Converter escrita em texto', 'selecione a escrita com o laço antes', 'Escrita→texto'],
    ['numero', ICON.numero, 'Números', 'cada toque põe o próximo número (1, 2, 3...) na página; toque de novo para o tamanho, a cor e o formato (U)', 'Números'],
];
// F1: as ferramentas que o professor escondeu da barra fixa (menu Ferramentas → "Na barra fixa")
const teachVisiveis = () => TEACH_ITEMS().filter(([k]) => !(cfg.ferrOcultas || []).includes(k));
const teachOn = () => ({ numero: tool === 'numero', strip: !!strip, protractor: !!protractor, esquadro: !!esquadro, compass: tool === 'compass', curtain: !!curtain, spot: !!spot, timer: timerOpen(), clock: clockOpen(), calc: calcOpen() });

function toolsPop(anchor) {
  const on = teachOn();
  const lado = cfg.teachSide === 'esq' ? 'esq' : 'dir';
  showPop(anchor, `<div class="tb-fixar"><span><b>Barra fixa</b> (estas ferramentas sempre à vista, ao lado do quadro):</span><div class="seg">
      <button data-lado="dir" class="${cfg.teachBar && lado === 'dir' ? 'on' : ''}">À direita</button>
      <button data-lado="esq" class="${cfg.teachBar && lado === 'esq' ? 'on' : ''}">À esquerda</button>
      <button data-fechar class="${cfg.teachBar ? '' : 'on'}">Só neste menu</button></div>
      <div class="row tb-nomes"><span>Nomes nas barras laterais:</span><div class="seg">${NOMES_BARRAS.map(([k, n]) => `<button data-nb="${k}" class="${k === modoNomes() ? 'on' : ''}" title="${k === 'auto' ? 'Com nomes em tela grande; só os ícones em notebook e projetor' : k === 'compacto' ? 'Barras finas, só os ícones, no estilo dos programas de desenho' : n}">${n}</button>`).join('')}</div></div></div>
    <div class="menu newkind tools">${TEACH_ITEMS().map(([k, ic, n, d]) =>
    `<button data-k="${k}" class="${on[k] ? 'on' : ''}">${ic}<span><b>${n}</b><small>${d}</small></span></button>`).join('')}</div>
    <div class="row tb-ocultas"><span>Na barra fixa:</span><div class="chips">${TEACH_ITEMS().map(([k, , n]) => `<button data-mostra="${k}" class="mk-chip${(cfg.ferrOcultas || []).includes(k) ? '' : ' on'}" title="${(cfg.ferrOcultas || []).includes(k) ? 'Escondida da barra fixa: toque para mostrar' : 'Na barra fixa: toque para esconder (continua neste menu)'}">${esc(n)}</button>`).join('')}</div></div>
    <small class="tb-note">Aberta, a barra também pode ir para qualquer lugar: destrave o cadeado (barra de cima) e arraste.</small>`, p => {
    p.querySelectorAll('[data-mostra]').forEach(x => x.onclick = () => {
      const k = x.dataset.mostra, oc = new Set(cfg.ferrOcultas || []);
      oc.has(k) ? oc.delete(k) : oc.add(k);
      cfg.ferrOcultas = [...oc]; saveCfg(); buildTeachBar(); placeBars();
      x.classList.toggle('on', !oc.has(k));
    });
    // Números ativo: tocar de novo no menu abre o estilo (sem a barra fixa, era o único caminho além da seleção)
    p.querySelectorAll('[data-k]').forEach(x => x.onclick = () => { hidePop(); toolAction(x.dataset.k, x.dataset.k === 'numero' && tool === 'numero' ? anchor : undefined); });
    p.querySelectorAll('[data-lado]').forEach(x => x.onclick = () => { hidePop(); setTeachBar(true, x.dataset.lado); });
    p.querySelector('[data-fechar]').onclick = () => { hidePop(); setTeachBar(false); };
    p.querySelectorAll('[data-nb]').forEach(x => x.onclick = () => { mudarNomesBarras(x.dataset.nb); p.querySelectorAll('[data-nb]').forEach(y => y.classList.toggle('on', y === x)); });
  });
}

// barra do professor "explodida": todas as ferramentas à vista (opcional, móvel como as outras barras)
// nomes embaixo dos ícones das barras laterais (criar, desenho, professor): "com nomes", "só ícones", "compacto" ou
// "automático" (o padrão: com nomes só em tela grande; em notebook e projetor, só os ícones, e a barra fica com cerca de
// metade da largura). O nome continua na dica ao pairar. Compacto (B4, P-ABERTURA, 22/11/2026): coluna fina de 42 px,
// ícones de 18 px de um só traço, fundo neutro, grupos separados por um traço fino e a ferramenta ativa com um filete
// na cor de destaque, como nos programas de desenho profissionais
const NOMES_BARRAS = [['nomes', 'Com nomes'], ['icones', 'Só ícones'], ['compacto', 'Compacto'], ['auto', 'Automático']];
const modoNomes = () => (NOMES_BARRAS.some(([k]) => k === cfg.barNomes) ? cfg.barNomes : 'auto');
function nomesNasBarras() {
  const m = modoNomes();
  return m === 'nomes' || (m === 'auto' && innerHeight >= 900 && innerWidth >= 1600);
}
let nomesAplicados = null;
function aplicarNomesBarras(forcar = false) {
  const n = nomesNasBarras(), compacto = modoNomes() === 'compacto', chave = `${n}:${compacto}`;
  if (!forcar && chave === nomesAplicados) return;
  nomesAplicados = chave;
  for (const id of ['createbar', 'drawbar']) $(id)?.classList.toggle('sem-nomes', !n);
  $('board')?.classList.toggle('barras-icones', !n);
  $('board')?.classList.toggle('barras-compacto', compacto);
  buildTeachBar(); placeBars();
}
function mudarNomesBarras(m) { cfg.barNomes = m; saveCfg(); aplicarNomesBarras(true); }

function setTeachBar(on, lado) {
  cfg.teachBar = !!on;
  if (lado) { cfg.teachSide = lado; resetBar('teach'); }   // escolher um lado desfaz a posição arrastada
  saveCfg();
  buildTeachBar();
  syncTeachBar();
  placeBars();
  syncFitas();
}
function buildTeachBar() {
  const b = $('teachbar');
  if (!b) return;
  b.hidden = !cfg.teachBar || !S;
  if (b.hidden) return;
  b.classList.toggle('esq', cfg.teachSide === 'esq');
  const nomes = nomesNasBarras();
  b.classList.toggle('nomes', nomes);
  b.innerHTML = teachVisiveis().map(([k, ic, n, d, curto]) => nomes
      ? `<button class="cb" data-k="${k}" title="${esc(n)}: ${esc(d)}">${ic}<small>${esc(curto)}</small></button>`
      : `<button class="ib" data-k="${k}" title="${esc(n)}: ${esc(d)}">${ic}</button>`).join('')
    + `<span class="sep"></span><div class="tb-acoes"><button class="ib" data-lado title="Passar a barra para o outro lado">⇄</button>`
    + `<button class="ib" data-nomes title="${nomes ? 'Só os ícones' : 'Mostrar os nomes'} nas barras laterais (o automático fica no menu das Ferramentas)">Aa</button>`
    + `<button class="ib" data-x title="Fechar a barra (as ferramentas continuam no botão da barra de cima)">${ICON.close}</button></div>`;
  b.querySelectorAll('[data-k]').forEach(x => x.onclick = () => toolAction(x.dataset.k, x));
  b.querySelector('[data-x]').onclick = () => setTeachBar(false);
  b.querySelector('[data-lado]').onclick = () => setTeachBar(true, cfg.teachSide === 'esq' ? 'dir' : 'esq');
  b.querySelector('[data-nomes]').onclick = () => mudarNomesBarras(nomes ? 'icones' : 'nomes');
  recolhivelDeNovo('teach');   // o botão de recolher some quando a barra é refeita
  syncTeachBar();
}
function syncTeachBar() {
  const b = $('teachbar');
  if (!b || b.hidden) return;
  const on = teachOn();
  b.querySelectorAll('[data-k]').forEach(x => x.classList.toggle('on', !!on[x.dataset.k]));
}

// holofote: painel flutuante com tamanho, formato e escurecimento (lembrados para a próxima aula)
const SPOT_PADRAO = { r: 150, forma: 'circulo', escuro: 0.78 };
function spotOff() { if (spot) { spot.el.remove(); spot = null; } }
function toggleSpot() {
  if (spot) { spotOff(); return; }
  const c = { ...SPOT_PADRAO, ...(cfg.spot || {}) };
  const el = document.createElement('div');
  el.className = 'timerbox spotbox';
  el.innerHTML = `<div class="tm-head"><span>Holofote</span><button class="ib" data-a="x" title="Desligar o holofote">${ICON.close}</button></div>
    <div class="tm-row"><small>Tamanho</small><input type="range" data-a="r" min="50" max="450" value="${c.r}"></div>
    <div class="tm-row"><small>Escurecer</small><input type="range" data-a="op" min="20" max="98" value="${Math.round(c.escuro * 100)}"></div>
    <div class="seg sp-forma">${[['circulo', 'Círculo'], ['quadrado', 'Quadrado'], ['faixa', 'Faixa']].map(([k, n]) =>
      `<button data-f="${k}" class="${c.forma === k ? 'on' : ''}">${n}</button>`).join('')}</div>`;
  document.body.appendChild(el);
  spot = { ...c, el };
  const salva = () => { cfg.spot = { r: spot.r, forma: spot.forma, escuro: spot.escuro }; saveCfg(); requestRender(false); };
  el.querySelector('[data-a="x"]').onclick = () => { spotOff(); requestRender(false); syncTeachBar(); syncPresentBar(); };
  el.querySelector('[data-a="r"]').oninput = e => { spot.r = +e.target.value; salva(); };
  el.querySelector('[data-a="op"]').oninput = e => { spot.escuro = +e.target.value / 100; salva(); };
  el.querySelectorAll('[data-f]').forEach(b => b.onclick = () => {
    spot.forma = b.dataset.f; el.querySelectorAll('[data-f]').forEach(x => x.classList.toggle('on', x === b)); salva();
  });
  draggable(el, 'lousa.spotPos');
}

// insere no centro da tela uma imagem já gerada ({blob, w, h} em px), selecionada para mover
async function inserirImagemPronta(im) {
  if (!S || !im?.blob) return;
  const alvo = S, src = await uploadAsset(im.blob);
  if (S !== alvo) return;
  const c = toWorld(W / 2, H / 2), z = S.view.zoom, k = Math.min(1, (W * 0.6) / im.w);
  const w = im.w * k / z, h = im.h * k / z;
  const it = { id: newId(), type: 'image', src, x: c.x - w / 2, y: c.y - h / 2, w, h };
  commit([...S.items, it]);
  sel = new Set([it.id]);
  setTool('select');
  toast('Calendário no quadro: arraste para posicionar');
}

// ================= F1: números (carimbos 1, 2, 3...) =================
// A contagem é por página: o próximo é o maior número da sequência ainda presente na página mais 1, calculado na hora a
// partir do quadro. D13 (26/11/2026): antes ele ficava guardado (n + 1 a cada carimbo) e não voltava com o Ctrl+Z; agora
// desfazer, apagar e refazer mudam o próximo junto. "Recomeçar" faz o próximo ser 1 (ou A) na página atual: os carimbos
// que já estavam nela ficam fora da conta, e a sequência nova conta só os postos depois. O estilo fica em cfg.carimbo.
let carimboRecomeco = null;   // { quadro, pagina, letras, antigos: ids dos carimbos que já estavam na página }
const estiloCarimbo = () => ({ ...CB.PADRAO, ...(cfg.carimbo || {}) });
const corDoCarimbo = () => estiloCarimbo().cor || cfg.tools[cfg.lastPen || 'pen0']?.color || '#c50f1f';
function paginaDoPonto(y) { return PG.isPages(S.board) ? PG.pageIndexAt(S.board.layout, y) : null; }
function recomecoDe(pag, letras) {
  const r = carimboRecomeco;
  return r && r.quadro === S.id && r.pagina === pag && r.letras === !!letras ? r : null;
}
function proximoCarimbo(pag, letras) {
  const L = S.board.layout, r = recomecoDe(pag, letras);
  return CB.proximo(S.items, letras, it => (pag === null || PG.pageOf(L, it) === pag) && !r?.antigos.has(it.id));
}
function carimbar(P) {
  const st = estiloCarimbo(), pag = paginaDoPonto(P.y), n = proximoCarimbo(pag, st.letras);
  const it = CB.itemCarimbo({ ...st, n, cor: corDoCarimbo() }, P.x, P.y, newId());
  commit([...S.items, it]);
  requestRender();
}
function recomecarCarimbos() {
  const pag = paginaDoPonto(toWorld(W / 2, H / 2).y), st = estiloCarimbo(), L = S.board.layout;
  const antigos = new Set(S.items.filter(it => CB.ehCarimbo(it) && !!it.carimbo.letras === !!st.letras
    && (pag === null || PG.pageOf(L, it) === pag)).map(it => it.id));
  carimboRecomeco = { quadro: S.id, pagina: pag, letras: !!st.letras, antigos };
  toast(`O próximo número${pag !== null ? ` da página ${pag + 1}` : ''} é ${CB.rotulo(1, st.letras)}`, 'comum');
}
// estilo dos números: o da ferramenta (próximos carimbos) ou, com aSelecao, também o dos carimbos selecionados
function numeroPop(anchor, aSelecao = false) {
  const st = estiloCarimbo(), cor = corDoCarimbo();
  const cores = [...new Set([...PEN_KEYS.map(k => cfg.tools[k]?.color).filter(Boolean), '#000000', '#c50f1f', '#0f6cbd', '#107c10', '#ca5010', '#8764b8', '#ffb900', '#ffffff'])].slice(0, 20);   // as cores das canetas e a paleta básica
  const prox = CB.rotulo(proximoCarimbo(paginaDoPonto(toWorld(W / 2, H / 2).y), st.letras), st.letras);
  showPop(anchor, `<h4>Números${aSelecao ? ' (os selecionados e os próximos)' : ''}</h4>
    <div class="row"><span>Tamanho</span><div class="seg">${Object.keys(CB.TAMANHOS).map(k => `<button data-tam="${k}" class="${k === st.tam ? 'on' : ''}">${k}</button>`).join('')}</div></div>
    <div class="row"><span>Formato</span><div class="seg">${CB.FORMAS.map(([k, n]) => `<button data-forma="${k}" class="${k === st.forma ? 'on' : ''}" title="${n}"><img alt="${n}" width="26" height="26" src="${CB.srcCarimbo({ n: 1, forma: k, preenchido: st.preenchido, tam: 'P', cor })}"></button>`).join('')}</div></div>
    <div class="row"><span>Fundo</span><div class="seg"><button data-cheio="1" class="${st.preenchido ? 'on' : ''}">Preenchido</button><button data-cheio="0" class="${st.preenchido ? '' : 'on'}">Só contorno</button></div></div>
    <div class="row"><span>Cor</span><div class="swatches">${cores.map(c => `<button class="sw${c === cor ? ' on' : ''}" data-cor="${c}" style="background:${c}" title="${corNome(c)}" aria-label="${corNome(c)}"></button>`).join('')}</div></div>
    ${aSelecao ? '' : `<div class="row"><span>Contagem</span><div class="seg"><button data-letras="0" class="${st.letras ? '' : 'on'}">1, 2, 3</button><button data-letras="1" class="${st.letras ? 'on' : ''}">A, B, C</button></div></div>
    <div class="row"><span>Próximo: <b>${esc(prox)}</b></span><button class="btn" data-a="recomecar">Recomeçar do ${CB.rotulo(1, st.letras)}</button></div>`}`, p => {
    const muda = m => {
      cfg.carimbo = { ...estiloCarimbo(), ...m }; saveCfg();
      if (aSelecao) {
        const ids = new Set([...sel].filter(id => CB.ehCarimbo(byId(id))));
        if (ids.size) commit(S.items.map(i => ids.has(i.id) ? CB.reestilizar(i, m) : i));
      }
      hidePop(); numeroPop(anchor, aSelecao);
    };
    p.querySelectorAll('[data-tam]').forEach(b => b.onclick = () => muda({ tam: b.dataset.tam }));
    p.querySelectorAll('[data-forma]').forEach(b => b.onclick = () => muda({ forma: b.dataset.forma }));
    p.querySelectorAll('[data-cheio]').forEach(b => b.onclick = () => muda({ preenchido: b.dataset.cheio === '1' }));
    p.querySelectorAll('[data-cor]').forEach(b => b.onclick = () => muda({ cor: b.dataset.cor }));
    p.querySelectorAll('[data-letras]').forEach(b => b.onclick = () => { cfg.carimbo = { ...estiloCarimbo(), letras: b.dataset.letras === '1' }; saveCfg(); hidePop(); numeroPop(anchor); });
    p.querySelector('[data-a="recomecar"]')?.addEventListener('click', () => { hidePop(); recomecarCarimbos(); });
  });
}

function toolAction(k, anchor) {
  const c = toWorld(W / 2, H / 2);
  if (k === 'protractor') protractor = protractor ? null : { x: c.x, y: c.y + 60 / S.view.zoom, angle: 0 };
  else if (k === 'esquadro') esquadro = esquadro ? null : { x: c.x - 150 / S.view.zoom, y: c.y + 90 / S.view.zoom, angle: 0, tipo: cfg.esquadroTipo || '45' };
  else if (k === 'compass') { if (tool === 'compass') setTool(cfg.lastPen || 'pen0'); else { setTool('compass'); toast('Compasso: arraste do centro até o raio; depois arraste em volta para desenhar o arco'); } }
  else if (k === 'curtain') curtain = curtain ? null : { y: H * 0.45 };
  else if (k === 'numero') { if (tool === 'numero' && anchor) return numeroPop(anchor); setTool(tool === 'numero' ? (cfg.lastPen || 'pen0') : 'numero'); if (tool === 'numero') toast('Números: toque onde quer o próximo número. Toque de novo na ferramenta para o estilo.', 'comum'); }
  else if (k === 'spot') toggleSpot();
  else if (k === 'timer') toggleTimer();
  else if (k === 'calc') toggleCalc(txt => { if (S) { textoNoCentro(txt); syncTeachBar(); } });
  else if (k === 'formula') formulaDialog();
  else if (k === 'plot') plotDialog();
  else if (k === 'clock') toggleClock();
  else if (k === 'strip') toggleStrip();
  else if (k === 'ocr') { if (sel.size) inkToText([...sel]); else { setTool('lasso'); toast('Circule a escrita com o laço e toque em "Converter em texto"'); } }
  requestRender(false);
  syncTeachBar(); syncPresentBar();
}

// ---------- transferidor ----------
const PROT_R = 210;
function protLocal(x, y) {
  const a = protractor.angle * Math.PI / 180, dx = x - protractor.x, dy = y - protractor.y;
  return { u: dx * Math.cos(a) + dy * Math.sin(a), v: -dx * Math.sin(a) + dy * Math.cos(a) };
}
function protWorld(u, v) {
  const a = protractor.angle * Math.PI / 180;
  return { x: protractor.x + u * Math.cos(a) - v * Math.sin(a), y: protractor.y + u * Math.sin(a) + v * Math.cos(a) };
}
// borda do transferidor perto do ponto: {mode:'arc', r} ou {mode:'base', v}; null se longe
function protEdge(x, y, width = 0) {
  if (!protractor) return null;
  const z = S.view.zoom, R0 = PROT_R / z, base = 14 / z, near = 36 / z, half = width / 2 + 1 / z;
  const l = protLocal(x, y), d = Math.hypot(l.u, l.v);
  if (l.v <= 0 && Math.abs(d - R0) < near) return { mode: 'arc', r: d >= R0 ? R0 + half : R0 - half };
  if (Math.abs(l.u) <= R0 && l.v > base - near && l.v < base + near) return { mode: 'base', v: l.v >= base ? base + half : base - half };
  return null;
}
function protSnap(pe, x, y) {
  const l = protLocal(x, y);
  if (pe.mode === 'base') { const R0 = PROT_R / S.view.zoom; return protWorld(Math.max(-R0, Math.min(R0, l.u)), pe.v); }
  let a = Math.atan2(l.v, l.u);               // metade de cima (v ≤ 0): ângulo entre −π e 0
  if (a > 0) a = l.u >= 0 ? 0 : -Math.PI;
  return protWorld(Math.cos(a) * pe.r, Math.sin(a) * pe.r);
}
function onProtractor(x, y) {
  if (!protractor) return false;
  const R = PROT_R / S.view.zoom, l = protLocal(x, y);
  return Math.hypot(l.u, l.v) <= R && l.v <= 14 / S.view.zoom;
}
function drawProtractor() {
  const z = S.view.zoom, R = PROT_R / z, g = octx;
  g.save();
  g.translate(protractor.x, protractor.y);
  g.rotate(protractor.angle * Math.PI / 180);
  g.beginPath(); g.moveTo(-R, 0); g.arc(0, 0, R, Math.PI, 0); g.lineTo(R, 14 / z); g.lineTo(-R, 14 / z); g.closePath();
  g.fillStyle = 'rgba(250,250,250,.86)'; g.fill();
  g.strokeStyle = '#8a8886'; g.lineWidth = 1 / z; g.stroke();
  g.strokeStyle = '#323130';
  g.beginPath();
  for (let d = 0; d <= 180; d++) {
    const a = Math.PI + d * Math.PI / 180, len = (d % 10 === 0 ? 18 : d % 5 === 0 ? 12 : 7) / z;
    g.moveTo(Math.cos(a) * R, Math.sin(a) * R); g.lineTo(Math.cos(a) * (R - len), Math.sin(a) * (R - len));
  }
  g.stroke();
  g.fillStyle = '#242424'; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let d = 0; d <= 180; d += 10) {
    const a = Math.PI + d * Math.PI / 180;
    g.font = `${11 / z}px "Segoe UI", sans-serif`;
    g.fillText(String(d), Math.cos(a) * (R - 30 / z), Math.sin(a) * (R - 30 / z));
    g.font = `${9 / z}px "Segoe UI", sans-serif`; g.fillStyle = '#8a8886';
    g.fillText(String(180 - d), Math.cos(a) * (R - 46 / z), Math.sin(a) * (R - 46 / z));
    g.fillStyle = '#242424';
  }
  g.strokeStyle = '#e81224'; g.lineWidth = 1.5 / z;
  g.beginPath(); g.moveTo(-10 / z, 0); g.lineTo(10 / z, 0); g.moveTo(0, -10 / z); g.lineTo(0, 6 / z); g.stroke();
  let ang = ((-protractor.angle % 360) + 360) % 360;
  g.font = `600 ${13 / z}px "Segoe UI", sans-serif`; g.fillStyle = '#0f6cbd';
  g.fillText(`${Math.round(ang)}°`, 0, -R * 0.42);
  g.restore();
}

// ---------- esquadro ----------
// alça de girar além da ponta do cateto maior; etiqueta do ângulo (toque troca 45° e 30°/60°) perto do canto reto
function esqLocal(u, v) {
  const z = S.view.zoom, a = esquadro.angle * Math.PI / 180;
  return { x: esquadro.x + (u * Math.cos(a) - v * Math.sin(a)) / z, y: esquadro.y + (u * Math.sin(a) + v * Math.cos(a)) / z };
}
const esqAlca = () => esqLocal(ESQ.CATETO + 26, 0);
const esqEtiqueta = () => esqLocal(56, esquadro.tipo === '45' ? -48 : -34);
function drawEsquadro() {
  const z = S.view.zoom, g = octx, [A, B, C] = ESQ.vertices(esquadro, z);
  g.save();
  g.beginPath(); g.moveTo(A.x, A.y); g.lineTo(B.x, B.y); g.lineTo(C.x, C.y); g.closePath();
  g.fillStyle = 'rgba(250,250,250,.86)'; g.fill();
  g.strokeStyle = '#8a8886'; g.lineWidth = 1 / z; g.stroke();
  // escala nos dois catetos, para dentro (96 px por polegada: 1 mm = 3,78 px de tela)
  g.strokeStyle = '#323130'; g.beginPath();
  for (const [P, Q, n] of [[A, B, esqLocal(0, -1)], [A, C, esqLocal(1, 0)]]) {
    const L = Math.hypot(Q.x - P.x, Q.y - P.y) * z, ux = (Q.x - P.x) / L, uy = (Q.y - P.y) / L;
    const nx = (n.x - A.x) * z, ny = (n.y - A.y) * z;
    for (let mm = 1; mm * 3.78 <= L - 30; mm++) {
      const d = mm * 3.78, t = mm % 10 === 0 ? 14 : mm % 5 === 0 ? 9 : 5;
      g.moveTo(P.x + ux * d / z, P.y + uy * d / z); g.lineTo(P.x + (ux * d + nx * t) / z, P.y + (uy * d + ny * t) / z);
    }
  }
  g.stroke();
  // canto reto, alça de girar e etiqueta
  const q = esqLocal(16, 0), r = esqLocal(16, -16), s2 = esqLocal(0, -16);
  g.beginPath(); g.moveTo(q.x, q.y); g.lineTo(r.x, r.y); g.lineTo(s2.x, s2.y); g.strokeStyle = '#8a8886'; g.stroke();
  const h = esqAlca();
  g.fillStyle = '#fff'; g.strokeStyle = '#0f6cbd'; g.lineWidth = 1.5 / z;
  g.beginPath(); g.moveTo(B.x, B.y); g.lineTo(h.x, h.y); g.stroke();
  g.beginPath(); g.arc(h.x, h.y, 9 / z, 0, Math.PI * 2); g.fill(); g.stroke();
  const e = esqEtiqueta(), ang = ((-esquadro.angle % 360) + 360) % 360;
  g.translate(e.x, e.y); g.rotate(esquadro.angle * Math.PI / 180);
  g.fillStyle = '#0f6cbd'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = `600 ${13 / z}px "Segoe UI", sans-serif`;
  g.fillText(esquadro.tipo === '45' ? '45°' : '30°/60°', 0, 0);
  g.font = `${11 / z}px "Segoe UI", sans-serif`; g.fillStyle = '#605e5c';
  g.fillText(`${Math.round(ang)}°`, 0, 16 / z);
  g.restore();
}

// ---------- compasso ----------
function compassDown(e, P) {
  if (!compassSt) action = { type: 'compassR', id: e.pointerId, cx: P.x, cy: P.y, x: P.x, y: P.y };
  else {
    const a0 = Math.atan2(P.y - compassSt.cy, P.x - compassSt.cx);
    action = { type: 'compassArc', id: e.pointerId, last: a0, pts: [compassSt.cx + Math.cos(a0) * compassSt.r, compassSt.cy + Math.sin(a0) * compassSt.r, 0.5] };
  }
}
function drawCompass() {
  const z = S.view.zoom, g = octx;
  let cx, cy, r, px, py;
  if (action?.type === 'compassR') { cx = action.cx; cy = action.cy; px = action.x; py = action.y; r = Math.hypot(px - cx, py - cy); }
  else if (compassSt) { ({ cx, cy, r } = compassSt); const h = hover ? toWorld(hover.x, hover.y) : { x: cx + r, y: cy }; const a = Math.atan2(h.y - cy, h.x - cx); px = cx + Math.cos(a) * r; py = cy + Math.sin(a) * r; }
  else return;
  g.save();
  g.setLineDash([6 / z, 6 / z]); g.strokeStyle = 'rgba(15,108,189,.45)'; g.lineWidth = 1 / z;
  g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
  g.setLineDash([]); g.strokeStyle = '#605e5c'; g.lineWidth = 2 / z;
  g.beginPath(); g.moveTo(cx, cy); g.lineTo(px, py); g.stroke();
  g.fillStyle = '#e81224'; g.beginPath(); g.arc(cx, cy, 4 / z, 0, Math.PI * 2); g.fill();
  if (action?.type === 'compassArc' && action.pts.length > 3) R.drawStroke(g, { type: 'stroke', tool: 'pen', color: currentInk().color, width: currentInk().width / z, pts: action.pts });
  g.font = `${12 / z}px "Segoe UI"`; g.fillStyle = '#0f6cbd';
  g.fillText(`r = ${Math.round(r)} px`, (cx + px) / 2 + 6 / z, (cy + py) / 2 - 6 / z);
  g.restore();
}

// ---------- cortina e holofote (coordenadas de tela) ----------
function drawShades() {
  const g = octx;
  if (curtain) {
    g.save();
    g.fillStyle = '#3b3a39'; g.fillRect(0, curtain.y, W, H - curtain.y);
    g.fillStyle = '#f3f2f1'; g.beginPath(); g.roundRect(W / 2 - 46, curtain.y - 12, 92, 24, 12); g.fill();
    g.fillStyle = '#323130'; g.font = '600 12px "Segoe UI"'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('⇕ cortina', W / 2, curtain.y);
    g.restore();
  }
  if (spot && hover) {
    g.save();
    g.fillStyle = `rgba(0,0,0,${spot.escuro})`;
    g.beginPath(); g.rect(0, 0, W, H);
    if (spot.forma === 'quadrado') g.roundRect(hover.x - spot.r, hover.y - spot.r, spot.r * 2, spot.r * 2, 10);
    else if (spot.forma === 'faixa') g.rect(0, hover.y - spot.r / 2, W, spot.r);
    else g.arc(hover.x, hover.y, spot.r, 0, Math.PI * 2, true);
    g.fill('evenodd');
    g.restore();
  }
}

function drawInstruments() {
  if (protractor) drawProtractor();
  if (esquadro) drawEsquadro();
  if (tool === 'compass' || action?.type === 'compassR') drawCompass();
  if (strip) {
    const z = S.view.zoom;
    octx.save(); octx.strokeStyle = '#0f6cbd'; octx.lineWidth = 2 / z; octx.setLineDash([8 / z, 5 / z]);
    octx.strokeRect(strip.x, strip.y, strip.w, strip.h);
    octx.setLineDash([]); octx.fillStyle = 'rgba(15,108,189,.06)'; octx.fillRect(strip.x, strip.y, strip.w, strip.h);
    // alça "arraste para mover" em cima da caixa
    const tw = 150 / z, th = 24 / z;
    octx.fillStyle = '#0f6cbd'; octx.beginPath(); octx.roundRect(strip.x, strip.y - th - 4 / z, tw, th, 6 / z); octx.fill();
    octx.fillStyle = '#fff'; octx.font = `600 ${12 / z}px "Segoe UI", sans-serif`; octx.textBaseline = 'middle';
    octx.fillText('✥ arraste para mover', strip.x + 8 / z, strip.y - th / 2 - 4 / z);
    octx.restore();
  }
}

function instrumentDown(e, P) {
  if (curtain && Math.abs(e.clientY - curtain.y) < 18) { action = { type: 'curtain', id: e.pointerId }; return true; }
  const inking = isPen(tool) || isHl(tool);
  if (esquadro) {
    const z = S.view.zoom, h = esqAlca(), et = esqEtiqueta();
    if (Math.hypot(P.x - h.x, P.y - h.y) * z < 16) { action = { type: 'esquadroGiro', id: e.pointerId }; return true; }
    const naEtiqueta = Math.hypot(P.x - et.x, P.y - et.y) * z < 22;
    if (naEtiqueta || (ESQ.dentro(esquadro, P.x, P.y, z) && !(inking && (e.pointerType === 'pen' || ESQ.ladoPerto(esquadro, P.x, P.y, z))))) {
      action = { type: 'esquadro', id: e.pointerId, px: P.x, py: P.y, sx: e.clientX, sy: e.clientY, etiqueta: naEtiqueta }; return true;
    }
  }
  if (protractor && onProtractor(P.x, P.y) && !(inking && (e.pointerType === 'pen' || protEdge(P.x, P.y)))) { action = { type: 'protractor', id: e.pointerId, px: P.x, py: P.y }; return true; }
  if (strip) {
    // "Levar a caixa": o próximo toque no quadro põe a caixa ali
    if (strip.levar) { strip.x = P.x - strip.w * 0.1; strip.y = P.y - strip.h * 0.6; strip.startX = strip.x; strip.levar = false; $('stMove').classList.remove('on'); requestRender(); action = { type: 'stripbox', id: e.pointerId, px: P.x, py: P.y }; return true; }
    // a caixa inteira (e a alça acima dela) arrasta: na lupa, a escrita é feita no painel, não no quadro
    const z = S.view.zoom, m = 16 / z, alca = 30 / z;
    if (P.x > strip.x - m && P.x < strip.x + strip.w + m && P.y > strip.y - alca && P.y < strip.y + strip.h + m) {
      action = { type: 'stripbox', id: e.pointerId, px: P.x, py: P.y }; return true;
    }
  }
  return false;
}
function instrumentMove(e) {
  if (e.pointerId !== action.id) return false;
  const P = pt(e);
  switch (action.type) {
    case 'curtain': curtain.y = Math.max(40, Math.min(H - 10, e.clientY)); break;
    case 'protractor': protractor.x += P.x - action.px; protractor.y += P.y - action.py; action.px = P.x; action.py = P.y; break;
    case 'esquadro':
      esquadro.x += P.x - action.px; esquadro.y += P.y - action.py; action.px = P.x; action.py = P.y;
      if (Math.hypot(e.clientX - action.sx, e.clientY - action.sy) > 6) action.etiqueta = false;   // virou arraste
      break;
    case 'esquadroGiro': {   // gira em volta do canto reto, de grau em grau (em passos maiores com o encaixe de giro)
      const g = Math.atan2(P.y - esquadro.y, P.x - esquadro.x) * 180 / Math.PI;
      const p = cfg.encaixe?.giro || 1;
      esquadro.angle = Math.round(g / p) * p;
      break;
    }
    case 'stripbox': strip.x += P.x - action.px; strip.y += P.y - action.py; action.px = P.x; action.py = P.y; requestRender(); break;
    case 'compassR': action.x = P.x; action.y = P.y; break;
    case 'compassArc': {
      const a = Math.atan2(P.y - compassSt.cy, P.x - compassSt.cx);
      let d = a - action.last;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      const n = Math.max(1, Math.ceil(Math.abs(d) * compassSt.r * S.view.zoom / 3));
      for (let i = 1; i <= n; i++) { const t = action.last + d * i / n; action.pts.push(compassSt.cx + Math.cos(t) * compassSt.r, compassSt.cy + Math.sin(t) * compassSt.r, 0.5); }
      action.last = a;
      break;
    }
    default: return false;
  }
  requestRender(false);
  return true;
}
function instrumentUp(a) {
  if (a.type === 'esquadro' && a.etiqueta) { esquadro.tipo = esquadro.tipo === '45' ? '3060' : '45'; cfg.esquadroTipo = esquadro.tipo; saveCfg(); }
  if (a.type === 'compassR') {
    const r = Math.hypot(a.x - a.cx, a.y - a.cy);
    compassSt = r * S.view.zoom > 6 ? { cx: a.cx, cy: a.cy, r } : null;
  } else if (a.type === 'compassArc' && a.pts.length > 6) {
    const ink = currentInk();
    commit([...S.items, { id: newId(), type: 'stroke', tool: 'pen', color: ink.color, width: ink.width / S.view.zoom, pts: a.pts }]);
  }
  requestRender();
}

// ---------- lupa de escrita ----------
const STRIP_MAG = 2.6;
function toggleStrip() {
  if (strip) { strip = null; $('strip').hidden = true; requestRender(); return; }
  $('strip').hidden = false;
  const cv = $('stripCv'), r = cv.getBoundingClientRect();
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  const z = S.view.zoom, w = r.width / STRIP_MAG / z, h = r.height / STRIP_MAG / z;
  const c = toWorld(W * 0.3, H * 0.35);
  strip = { x: c.x, y: c.y, w, h, sw: r.width, sh: r.height };
  requestRender();
}
function stripToWorld(sx, sy) { const k = strip.sw / strip.w; return { x: strip.x + sx / k, y: strip.y + sy / k }; }
function drawStrip() {
  const cv = $('stripCv'), g = cv.getContext('2d'), k = strip.sw / strip.w;
  const view = { x: -strip.x * k, y: -strip.y * k, zoom: k };
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (PG.isPages(S.board)) PG.drawPages(g, S.board, view, strip.sw, strip.sh);
  else R.drawBackground(g, S.board.background, view, strip.sw, strip.sh);
  // linha-guia de base
  g.strokeStyle = 'rgba(15,108,189,.35)'; g.setLineDash([6, 6]);
  g.beginPath(); g.moveTo(0, strip.sh * 0.72); g.lineTo(strip.sw, strip.sh * 0.72); g.stroke(); g.setLineDash([]);
  g.setTransform(dpr * k, 0, 0, dpr * k, dpr * view.x, dpr * view.y);
  const box = { x: strip.x, y: strip.y, w: strip.w, h: strip.h };
  for (const it of S.items) if (!oculto(it) && R.boxesTouch(R.bbox(it), box)) R.drawItem(g, it);
  if (action?.type === 'draw') R.drawStroke(g, action.stroke);
}
function initStrip() {
  const cv = $('stripCv');
  // a faixa repassa a caneta ao editor como se ela estivesse escrevendo na caixa do quadro
  const fake = (e, list) => {
    const r = cv.getBoundingClientRect();
    const map = ev => { const w = stripToWorld(ev.clientX - r.left, ev.clientY - r.top), s = toScreen(w.x, w.y);
      return { clientX: s.x, clientY: s.y, pointerId: ev.pointerId, pointerType: ev.pointerType, pressure: ev.pressure, buttons: ev.buttons, button: ev.button, timeStamp: ev.timeStamp, shiftKey: ev.shiftKey }; };
    const m = map(e);
    m.getCoalescedEvents = () => (list || []).map(map);
    m.getPredictedEvents = () => [];
    return m;
  };
  cv.addEventListener('pointerdown', e => { if (!strip) return; try { cv.setPointerCapture(e.pointerId); } catch {} if (!isPen(tool) && !isHl(tool) && tool !== 'eraser') setTool(cfg.lastPen || 'pen0'); onDown(fake(e)); });
  cv.addEventListener('pointermove', e => { if (!strip) return; onMove(fake(e, e.getCoalescedEvents?.())); });
  cv.addEventListener('pointerup', e => {
    if (!strip) return;
    onUp(fake(e));
    const r = cv.getBoundingClientRect();
    if (e.clientX - r.left > r.width * 0.82) { strip.x += strip.w * 0.6; requestRender(); }  // avança sozinha perto do fim
  });
  cv.addEventListener('pointercancel', e => strip && onUp(fake(e)));
  cv.addEventListener('contextmenu', e => e.preventDefault());
  $('stLeft').onclick = () => { strip.x -= strip.w * 0.6; requestRender(); };
  $('stRight').onclick = () => { strip.x += strip.w * 0.6; requestRender(); };
  $('stNewLine').onclick = () => { strip.y += strip.h * 1.05; strip.x = strip.startX ?? strip.x; requestRender(); };
  $('stHere').onclick = () => { strip.startX = strip.x; toast('Início da linha marcado aqui'); };
  $('stClose').onclick = () => toggleStrip();
  $('stMove').onclick = () => {
    strip.levar = !strip.levar; $('stMove').classList.toggle('on', strip.levar);
    if (strip.levar) toast('Toque no quadro onde quer escrever: a caixa vai para lá');
  };
  // o painel da lupa também muda de lugar: arraste pela alça ⠿ (a posição fica guardada)
  const painel = $('strip'), grip = $('stGrip');
  const pos = () => { try { return JSON.parse(localStorage.getItem('lousa.stripPos') || 'null'); } catch { return null; } };
  const aplica = p => { if (!p) return; painel.style.top = Math.max(0, Math.min(innerHeight - 120, p.y)) + 'px'; painel.style.bottom = 'auto'; };
  aplica(pos());
  grip.onpointerdown = e => {
    const r = painel.getBoundingClientRect(), dy = e.clientY - r.top;
    grip.setPointerCapture(e.pointerId);
    grip.onpointermove = ev => aplica({ y: ev.clientY - dy });
    grip.onpointerup = () => { grip.onpointermove = null; try { localStorage.setItem('lousa.stripPos', JSON.stringify({ y: painel.getBoundingClientRect().top })); } catch {} };
  };
  $('stTopo').onclick = () => { const emCima = painel.getBoundingClientRect().top < innerHeight / 2; const y = emCima ? innerHeight - painel.offsetHeight - 64 : 70; aplica({ y }); try { localStorage.setItem('lousa.stripPos', JSON.stringify({ y })); } catch {} };
}

// ---------- fórmula ----------
async function formulaDialog(edit = null) {
  const target = S;
  const d = document.createElement('dialog');
  d.className = 'formula';
  d.innerHTML = `<div class="dlg-head"><h3>${edit ? 'Editar fórmula' : 'Inserir fórmula'}</h3><button class="ib" data-a="x" title="Fechar" aria-label="Fechar">${ICON.close}</button></div>
    <textarea id="fxIn" rows="3" spellcheck="false" placeholder="ex.: K_c = \\frac{[C]^c[D]^d}{[A]^a[B]^b}">${edit?.latex ? esc(edit.latex) : ''}</textarea>
    <div class="fx-chips">${['\\frac{a}{b}', 'x^{2}', 'x_{i}', '\\sqrt{x}', '\\Delta H', '\\rightleftharpoons', '\\rightarrow', '\\pm', '\\cdot', '\\alpha', '\\beta', '\\pi', '\\sum_{i=1}^{n}', '\\int_{a}^{b}', '\\ce{}'].filter(x => x !== '\\ce{}').map(c => `<button class="btn" data-c="${c}">${c}</button>`).join('')}</div>
    <div class="fx-prev" id="fxPrev"></div><div class="fx-err" id="fxErr"></div>
    <div class="acts"><button class="btn" data-a="x">Cancelar</button><button class="btn primary" data-a="ok">${edit ? 'Atualizar' : 'Inserir'}</button></div>`;
  document.body.appendChild(d);
  const inp = d.querySelector('#fxIn'), prev = d.querySelector('#fxPrev'), err = d.querySelector('#fxErr');
  const upd = async () => { await previewLatex(prev, inp.value); err.textContent = inp.value ? (await validateLatex(inp.value)) || '' : ''; };
  inp.addEventListener('input', upd);
  inp.addEventListener('keydown', e => e.stopPropagation());
  d.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { const p = inp.selectionStart; inp.setRangeText(b.dataset.c, p, inp.selectionEnd, 'end'); inp.focus(); upd(); });
  const close = () => { d.close(); d.remove(); };
  d.querySelectorAll('[data-a="x"]').forEach(b => b.onclick = close);
  d.querySelector('[data-a="ok"]').onclick = async () => {
    const latex = inp.value.trim();
    if (!latex) return close();
    const bad = await validateLatex(latex);
    if (S !== target || !d.open) return close();
    if (bad) { err.textContent = bad; return; }
    try {
      const color = edit?.color || textColor();
      const { blob, w, h } = await formulaImage(latex, color, 40);
      if (S !== target || !d.open) return close();
      const src = await uploadAsset(blob);
      if (S !== target || !d.open) return close();
      if (edit) {
        const k = edit.h / (edit.ph || h);
        const n = { ...edit, src, latex, w: w * k, h: h * k, ph: h };
        commit(S.items.map(i => i.id === edit.id ? n : i));
      } else {
        const c = toWorld(W / 2, H / 2), z = S.view.zoom;
        const it = { id: newId(), type: 'image', latex, color, src, x: c.x - w / 2 / z, y: c.y - h / 2 / z, w: w / z, h: h / z, ph: h };
        commit([...S.items, it]);
        sel = new Set([it.id]);
        setTool('select');
      }
      close();
    } catch (e) { err.textContent = 'Não foi possível gerar a imagem: ' + e.message; }
  };
  d.showModal();
  inp.focus();
  upd();
}

// ---------- biblioteca ----------
// ---------- escrita → texto ----------
async function inkToText(ids) {
  const target = S;
  if (serverInfo().ocr === false) return toast(ocrAviso(serverInfo()) || 'A conversão de escrita em texto usa o reconhecedor do Windows e não está disponível neste sistema.', 'grave');
  const strokes = S.items.filter(i => ids.includes(i.id) && i.type === 'stroke' && i.tool === 'pen');
  if (!strokes.length) return toast('Selecione a escrita (traços de caneta) com o laço');
  const z = S.view.zoom;
  toast('Reconhecendo a escrita…', 'andamento');
  let palavras;
  try { palavras = await recognizeInk(strokes.map(s => { const o = []; for (let i = 0; i < s.pts.length; i += 3) o.push(s.pts[i] * z, s.pts[i + 1] * z); return o; })); }
  catch (e) { return toast(e.message, 'grave'); }
  if (S !== target) return toast('Reconhecimento cancelado: o quadro foi fechado.', 'comum');
  if (!palavras.length) return toast('Não reconheci texto nessa seleção');
  const box = R.unionBox(strokes);
  const hs = strokes.map(s => R.bbox(s).h).sort((a, b) => a - b);
  const size = Math.max(10 / z, hs[Math.floor(hs.length / 2)] * 1.1);
  // só nomes da lista: a fonte vem da configuração salva e entra no HTML do diálogo
  const FONTES = ['Segoe Script', 'Segoe Print', 'Ink Free', 'Lucida Handwriting', 'Segoe UI', 'Times New Roman'];
  const font = FONTES.includes(cfg.ocrFont) ? cfg.ocrFont : 'Segoe Script';
  const aviso = ocrAvisado ? '' : ocrAviso(serverInfo());   // reconhecedor de outro idioma: avisa uma vez por sessão
  if (aviso) ocrAvisado = true;
  const d = document.createElement('dialog');
  d.innerHTML = `<div class="dlg-head"><h3>Texto reconhecido</h3></div>${aviso ? `<small class="tb-nota">${esc(aviso)}</small>` : ''}
    <input type="text" id="ocrIn" value="${esc(palavras.map(c => c[0]).join(' '))}" style="font: 22px '${font}', 'Segoe UI'">
    <div class="ocr-words">${palavras.map((c, i) => `<div>${c.slice(0, 5).map(w => `<button class="btn" data-i="${i}" data-w="${esc(w)}">${esc(w)}</button>`).join('')}</div>`).join('')}</div>
    <div class="row"><span>Fonte</span><select id="ocrFont">${FONTES.map(f => `<option ${f === font ? 'selected' : ''} style="font-family:'${f}'">${f}</option>`).join('')}</select></div>
    <div class="acts"><button class="btn" data-a="x">Cancelar</button><button class="btn primary" data-a="ok">Substituir a escrita</button></div>`;
  document.body.appendChild(d);
  const inp = d.querySelector('#ocrIn'), cur = palavras.map(c => c[0]);
  inp.addEventListener('keydown', e => e.stopPropagation());
  d.querySelectorAll('[data-w]').forEach(b => b.onclick = () => { cur[+b.dataset.i] = b.dataset.w; inp.value = cur.join(' '); });
  d.querySelector('#ocrFont').onchange = e => { inp.style.fontFamily = `'${e.target.value}', 'Segoe UI'`; };
  d.querySelector('[data-a="x"]').onclick = () => { d.close(); d.remove(); };
  d.querySelector('[data-a="ok"]').onclick = () => {
    const text = inp.value.trim(), f = d.querySelector('#ocrFont').value;
    d.close(); d.remove();
    if (S !== target) return;
    if (!text) return;
    cfg.ocrFont = f; saveCfg();
    const meas = document.createElement('canvas').getContext('2d');
    const it = { id: newId(), type: 'text', x: box.x, y: box.y, text, color: strokes[0].color, size, font: f, ink: strokes };
    meas.font = `${size}px ${R.fontOf(it)}`;
    it.w = meas.measureText(text).width + 2;
    const rm = new Set(strokes.map(s => s.id));
    commit([...S.items.filter(i => !rm.has(i.id)), it]);
    sel = new Set([it.id]);
    setTool('select');
  };
  toast('Pronto: confira o texto', 'comum');
  d.showModal();
  inp.focus();
}


// tamanho da letra de caixas de texto e notas: lido, trocado e com a caixa ajustada ao texto
function tamanhoAtual(n) { return n.type === 'text' ? n.size : (n.fs || R.noteFontSize(n)); }
function comTamanho(n, v) { v = Math.max(6, v); return n.type === 'text' ? { ...n, size: v } : { ...n, fs: v }; }
function ajustaCaixa(n) {
  if (n.type === 'text') {   // caixa de texto acompanha a linha mais longa
    const meas = document.createElement('canvas').getContext('2d');
    meas.font = `${R.estiloDe(n)}${n.size}px ${R.fontOf(n)}`;
    n.w = Math.max(...n.text.split('\n').map(l => meas.measureText(l).width)) + 2;
  } else if (n.type === 'note') return R.noteFitted(n);   // nota cresce para baixo em vez de cortar o texto
  return n;
}
function aplicaNoTexto(fn) {
  commit(S.items.map(i => sel.has(i.id) && (i.type === 'text' || i.type === 'note') ? ajustaCaixa(fn({ ...i })) : i));
}
// A− e A+ (barra da seleção e menu Texto): 20% de cada vez, em textos e notas
function mudaTamanho(maior) {
  aplicaNoTexto(n => comTamanho(n, tamanhoAtual(n) * (maior ? 1.2 : 1 / 1.2)));
}

// formatação do texto selecionado (caixas de texto e notas): fonte, tamanho, negrito, itálico e alinhamento
function fontPop(anchor) {
  const fonts = ['Segoe UI', 'Arial', 'Calibri', 'Cambria', 'Georgia', 'Times New Roman', 'Verdana', 'Consolas', 'Segoe Script', 'Segoe Print', 'Ink Free', 'Lucida Handwriting', 'Comic Sans MS'];
  const alvo = S.items.filter(i => sel.has(i.id) && (i.type === 'text' || i.type === 'note'));
  if (!alvo.length) return;
  const a0 = alvo[0], temNota = alvo.some(i => i.type === 'note');
  const ALS = [['left', 'Esquerda', '<path d="M4 6h16M4 10h10M4 14h16M4 18h10"/>'], ['center', 'Centro', '<path d="M4 6h16M7 10h10M4 14h16M7 18h10"/>'],
    ['right', 'Direita', '<path d="M4 6h16M10 10h10M4 14h16M10 18h10"/>'], ['justify', 'Justificar', '<path d="M4 6h16M4 10h16M4 14h16M4 18h10"/>']];
  const ic = d => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">${d}</svg>`;
  const atual = Math.round(tamanhoAtual(a0)), auto = a0.type === 'note' && !a0.fs;
  showPop(anchor, `<h4>Texto</h4>
    <div class="seg"><button data-x="b" class="${a0.b ? 'on' : ''}" title="Negrito"><b>N</b></button><button data-x="i" class="${a0.i ? 'on' : ''}" title="Itálico"><i>I</i></button>
      ${ALS.map(([k, n, d]) => `<button data-al="${k}" class="${(a0.al || 'left') === k ? 'on' : ''}" title="${n}">${ic(d)}</button>`).join('')}</div>
    <h4>Tamanho <small style="font-weight:400;color:#666">(agora ${atual}${auto ? ', ajustado à nota' : ''})</small></h4>
    <div class="seg"><button data-z="-1" title="Diminuir 20%">A−</button>${TAMANHOS.map(v => `<button data-ts="${v}" class="${!auto && atual === v ? 'on' : ''}">${v}</button>`).join('')}<button data-z="1" title="Aumentar 20%">A+</button></div>
    ${temNota ? `<div class="seg"><button data-ns="0" class="${auto ? 'on' : ''}" title="A letra fica do maior tamanho que cabe na nota e muda quando a nota muda de tamanho">Ajustar à nota</button></div>` : ''}
    <h4>Fonte <small style="font-weight:400;color:#666">(instaladas no computador; nada é embutido no Giz Livre)</small></h4><div class="menu fontes">${fonts.map(f => `<button data-f="${f}" class="${(a0.font || 'Segoe UI') === f ? 'on' : ''}" style="font-family:'${f}'">${f}</button>`).join('')}</div>`, p => {
    const aplica = fn => { aplicaNoTexto(fn); hidePop(); fontPop(anchor); };
    p.querySelector('[data-x="b"]').onclick = () => { const v = !a0.b; aplica(n => ({ ...n, b: v || undefined })); };
    p.querySelector('[data-x="i"]').onclick = () => { const v = !a0.i; aplica(n => ({ ...n, i: v || undefined })); };
    p.querySelectorAll('[data-al]').forEach(x => x.onclick = () => aplica(n => ({ ...n, al: x.dataset.al === 'left' ? undefined : x.dataset.al })));
    p.querySelectorAll('[data-ts]').forEach(x => x.onclick = () => aplica(n => comTamanho(n, +x.dataset.ts)));
    p.querySelectorAll('[data-z]').forEach(x => x.onclick = () => { mudaTamanho(+x.dataset.z > 0); hidePop(); fontPop(anchor); });
    p.querySelectorAll('[data-ns]').forEach(x => x.onclick = () => aplica(n => n.type === 'note' ? { ...n, fs: undefined, h: n.hb || n.h, hb: undefined } : n));
    p.querySelectorAll('[data-f]').forEach(x => x.onclick = () => aplica(n => ({ ...n, font: x.dataset.f === 'Segoe UI' ? undefined : x.dataset.f })));
  }, 'above');
}


// ================= plotar função =================
// sistema de coordenadas do plano cartesiano da folha: origem, px por unidade e faixa visível (em unidades)
function cartesianFrame() {
  const bg = S.board.background, cell = CELL * (PAPER_SIZE[bg.size] || 1);
  let o, area;
  if (PG.isPages(S.board)) {
    const r = PG.pageRect(S.board.layout, curPage());
    o = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    area = r;
  } else {
    o = bg.origin || { x: 0, y: 0 };
    const a = toWorld(0, 0), b = toWorld(W, H);
    area = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  }
  return {
    ox: o.x, oy: o.y, cell,
    xmin: (area.x - o.x) / cell, xmax: (area.x + area.w - o.x) / cell,
    ymin: (o.y - (area.y + area.h)) / cell, ymax: (o.y - area.y) / cell,
  };
}

// retângulo do mundo onde entra um gráfico com escala própria: a página atual ou o miolo da tela (longe das barras)
function plotArea() {
  if (PG.isPages(S.board)) return PG.pageRect(S.board.layout, curPage());
  const a = toWorld(W * 0.14, H * 0.16), b = toWorld(W * 0.86, H * 0.84);
  return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
}

// animação de um parâmetro (EXPERIMENTAL): a curva fica na camada de cima (nada é gravado até "Fixar").
// Começa parada no valor escolhido no diálogo; só anda quando o professor toca em "Animar".
let plotAnim = null;   // { f, frame, valores, anim, t0, tPausa, color, width, grp, el }
function drawPlotAnim() {
  if (!plotAnim) return;
  const A = plotAnim, t = ((A.tPausa ?? performance.now()) - A.t0) / 1000;
  // valor escolhido à mão (controle ou caixa) congela a curva nesse valor
  const anim = A.manual != null ? { ...A.anim, min: A.manual, max: A.manual } : A.anim;
  const r = animatedCurve(A.f, A.frame, A.valores, anim, t);
  A.atual = r;
  if (A.manual == null) { A.sl.value = r.valor; if (document.activeElement !== A.num) A.num.value = fmtNum(+r.valor.toFixed(4)).replace('−', '-'); }
  drawPolylines(octx, r.linhas, { color: inkShown(A.color), width: A.width });
  const lb = A.el.querySelector('.an-v');
  const txt = `${A.anim.n} = ${fmtNum(+r.valor.toFixed(3))}`;
  if (lb.textContent !== txt) lb.textContent = txt;
}
function stopPlotAnim() {
  if (!plotAnim) return;
  plotAnim.el.remove(); plotAnim = null;
  requestRender(false);
}
function startPlotAnim(f, frame, valores, p, color, width, grp) {
  stopPlotAnim();
  const el = document.createElement('div');
  el.className = 'timerbox animbox';
  const cores = [...new Set([color, '#000000', '#e81224', '#0078d4', '#16c60c', '#f7630c', '#886ce4'])];
  el.innerHTML = `<div class="tm-head"><span>Variar ${esc(p.n)} <small class="an-exp">experimental</small></span><button class="ib" data-a="x" title="Fechar (a curva já plotada fica)">${ICON.close}</button></div>
    <div class="an-v"></div>
    <div class="tm-row an-man"><input type="range" data-a="sl" min="${p.min}" max="${p.max}" step="${p.passo || 'any'}" title="Arraste para escolher o valor">
      <input type="text" inputmode="decimal" data-a="num" title="Digite o valor exato (vírgula ou ponto)"></div>
    <div class="tm-row an-cores"><small>Cor</small>${cores.map(c => `<button class="sw${c === color ? ' on' : ''}" data-cor="${c}" style="background:${c}" title="${corNome(c)}"></button>`).join('')}</div>
    <div class="tm-row"><button class="btn" data-a="pp" title="Faz o valor ir do mínimo ao máximo e voltar (tecla Espaço)">▶ Animar</button><button class="btn primary" data-a="fix" title="Grava no quadro a curva deste valor, nesta cor (tecla Enter)">Fixar esta curva</button></div>
    <div class="tm-row"><small>Velocidade</small><input type="range" data-a="vel" min="1" max="12" value="4" title="Segundos por ida e volta"></div>
    <small class="tb-note">Escolha o valor e a cor e toque em <b>Fixar</b> (ou tecle <b>Enter</b>); repita para comparar curvas. <b>Espaço</b> anima e pausa.</small>`;
  document.body.appendChild(el);
  draggable(el, 'lousa.animPos');
  const v0 = Math.max(p.min, Math.min(p.max, +valores[p.n]));
  const agora = performance.now();
  plotAnim = { f, frame, valores, anim: { n: p.n, min: p.min, max: p.max, periodo: 4, modo: 'vaivem' }, t0: agora, tPausa: agora, color, width, grp, el };
  const A = plotAnim, pp = el.querySelector('[data-a="pp"]');
  A.sl = el.querySelector('[data-a="sl"]'); A.num = el.querySelector('[data-a="num"]');
  A.manual = isFinite(v0) ? v0 : p.min;   // começa parada no valor do diálogo
  A.sl.value = A.manual; A.num.value = fmtNum(+A.manual.toFixed(4)).replace('−', '-');
  el.querySelector('[data-a="x"]').onclick = stopPlotAnim;
  const pausa = () => { if (A.tPausa == null) A.tPausa = performance.now(); pp.textContent = '▶ Animar'; };
  pp.onclick = () => {
    if (A.tPausa == null && A.manual == null) pausa();
    else { A.t0 += performance.now() - (A.tPausa ?? performance.now()); A.tPausa = null; A.manual = null; pp.textContent = '❚❚ Pausar'; }
    requestRender(false);
  };
  el.querySelectorAll('[data-cor]').forEach(b => b.onclick = () => {
    A.color = b.dataset.cor; el.querySelectorAll('[data-cor]').forEach(x => x.classList.toggle('on', x === b)); requestRender(false);
  });
  // escolher o valor à mão: para a animação e mostra a curva exatamente nesse valor
  const escolhe = v => { if (!isFinite(v)) return; A.manual = v; pausa(); requestRender(false); };
  A.sl.oninput = () => { escolhe(+A.sl.value); A.num.value = fmtNum(+(+A.sl.value).toFixed(4)).replace('−', '-'); };
  A.num.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); A.fixa(); } });
  A.num.oninput = () => { const v = parseFloat(String(A.num.value).replace(',', '.')); if (isFinite(v)) { escolhe(v); A.sl.value = v; } };
  el.querySelector('[data-a="vel"]').oninput = e => {
    // mantém a fase ao mudar o período
    const now = A.tPausa ?? performance.now(), frac = (now - A.t0) / (A.anim.periodo * 1000);
    A.anim = { ...A.anim, periodo: 16 - +e.target.value };
    A.t0 = now - frac * A.anim.periodo * 1000;
  };
  A.alterna = () => pp.onclick();
  // com o foco no painel (controle deslizante ou botão), Espaço e Enter também valem, sem disparar o botão em foco
  el.addEventListener('keydown', e => {
    if (e.target === A.num || (e.code !== 'Space' && e.key !== 'Enter')) return;
    e.preventDefault(); e.stopPropagation(); if (e.repeat) return;
    if (e.code === 'Space') A.alterna(); else A.fixa();
  });
  el.querySelector('[data-a="fix"]').onclick = A.fixa = () => {
    const v = A.atual?.valores || A.valores;
    const novos = plotStrokes(A.f, { ...A.frame, color: A.color, width: A.width, id: newId, valores: v })
      .map(s => ({ ...s, plot: `${A.anim.n} = ${fmtNum(+v[A.anim.n].toFixed(3))}`, ...(A.grp ? { grp: A.grp } : {}) }));
    if (novos.length) { commit([...S.items, ...novos]); toast('Curva fixada no quadro'); }
  };
  requestRender(false);
}

function plotDialog() {
  const bg = S.board.background, isCart = bg.pattern === 'cartesian';
  const d = document.createElement('dialog');
  d.className = 'formula plotdlg';
  const ultimo = cfg.lastPlot || 'x^2 - 4';
  let model = null, vals = {};
  d.innerHTML = `<div class="dlg-head"><h3>Plotar função</h3><button class="ib" data-a="x" title="Fechar" aria-label="Fechar">${ICON.close}</button></div>
    <div class="seg pl-tabs"><button data-tab="livre">Função livre</button><button data-tab="modelos">Modelos por área</button></div>
    <div class="pl-models" hidden>
      <div class="seg pl-areas">${FN_AREAS.map(a => `<button data-area="${a.id}">${esc(a.nome)}</button>`).join('')}</div>
      <div class="fx-chips pl-list"></div>
    </div>
    <label class="tb-line" style="font-size:18px">y = <input id="plIn" type="text" spellcheck="false" style="flex:1;font:18px Consolas,monospace;padding:6px 8px;border:1px solid #d1d1d1;border-radius:6px" value="${esc(ultimo)}"></label>
    <small class="pl-nota tb-note" hidden></small>
    <div class="fx-chips pl-free">${['x^2 - 4', '2x + 1', '2sen(x)', 'cos(x)', 'raiz(x)', '1/x', 'abs(x)', 'ln(x)', 'e^x', '-x^2 + 3x'].map(c => `<button class="btn" data-c="${esc(c)}">${esc(c)}</button>`).join('')}</div>
    <div class="pl-params"></div>
    <div class="tb-line"><span>x de</span><input id="plA" type="number" step="any" style="width:80px"><span>até</span><input id="plB" type="number" step="any" style="width:80px"><small class="pl-xhint">(vazio = toda a área visível)</small></div>
    <label class="tb-line"><input type="checkbox" id="plAxes" ${isCart ? '' : 'checked'}> Desenhar os eixos com números (dá para apagar ou mover)</label>
    <label class="tb-line"><input type="checkbox" id="plLabel" checked> Escrever "y = …" ao lado do gráfico</label>
    <div class="tb-line pl-anim" hidden><span>Variar</span><select id="plAnimP"></select><small><b>experimental:</b> abre um painel para mudar o parâmetro e fixar curvas em cores diferentes</small></div>
    <div class="fx-err" id="plErr"></div>
    <small class="tb-note pl-help">Use x, números (vírgula ou ponto), + − * / ^, parênteses e sen, cos, tg, raiz, abs, ln, log, exp, pi, e. Ex.: <b>0,5x^3 − 2x</b></small>
    <div class="acts"><button class="btn" data-a="x">Cancelar</button><button class="btn primary" data-a="ok">Plotar</button></div>`;
  document.body.appendChild(d);
  const $d = s => d.querySelector(s);
  const inp = $d('#plIn'), err = $d('#plErr');
  const opts = () => model ? { params: model.params } : {};
  const check = () => { try { compileFn(inp.value, opts()); err.textContent = ''; return true; } catch (e) { err.textContent = e.message; return false; } };
  inp.addEventListener('input', check);
  d.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' && e.target.tagName === 'INPUT') $d('[data-a="ok"]').click(); });
  d.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { inp.value = b.dataset.c; check(); inp.focus(); });

  // parâmetros do modelo: um controle deslizante por parâmetro
  const paramsUI = () => {
    const box = $d('.pl-params');
    if (!model) { box.innerHTML = ''; return; }
    box.innerHTML = model.params.map(p => `<div class="pl-p" title="${esc(p.desc || '')}"><b>${esc(p.n)}</b>
      <input type="range" data-p="${esc(p.n)}" min="${p.min}" max="${p.max}" step="${p.passo || 'any'}" value="${vals[p.n]}">
      <input type="number" data-pn="${esc(p.n)}" step="${p.passo || 'any'}" value="${vals[p.n]}"><small>${esc(p.desc || '')}</small></div>`).join('');
    box.querySelectorAll('[data-p]').forEach(r => r.oninput = () => { vals[r.dataset.p] = +r.value; box.querySelector(`[data-pn="${r.dataset.p}"]`).value = r.value; });
    box.querySelectorAll('[data-pn]').forEach(r => r.oninput = () => { if (r.value !== '' && isFinite(+r.value)) { vals[r.dataset.pn] = +r.value; box.querySelector(`[data-p="${r.dataset.pn}"]`).value = r.value; } });
    const sel = $d('#plAnimP');
    sel.innerHTML = `<option value="">— não animar —</option>` + model.params.map(p => `<option value="${esc(p.n)}"${p.n === model.anima ? ' selected' : ''}>${esc(p.n)}${p.desc ? ' (' + esc(p.desc) + ')' : ''}</option>`).join('');
  };
  const pickModel = m => {
    model = m; vals = valoresPadrao(m);
    inp.value = m.expr;
    $d('.pl-nota').hidden = false;
    $d('.pl-nota').innerHTML = `<b>${esc(m.nome)}</b>: ${esc(m.nota || '')}. Eixo x: ${esc(m.eixoX || 'x')} · eixo y: ${esc(m.eixoY || 'y')}`;
    $d('#plA').value = m.x[0]; $d('#plB').value = m.x[1];
    $d('#plAxes').checked = true;
    d.querySelectorAll('.pl-list [data-m]').forEach(b => b.classList.toggle('on', b.dataset.m === m.id));
    paramsUI(); check();
  };
  const showArea = id => {
    const a = FN_AREAS.find(x => x.id === id) || FN_AREAS[0];
    cfg.plotArea = a.id; saveCfg();
    d.querySelectorAll('[data-area]').forEach(b => b.classList.toggle('on', b.dataset.area === a.id));
    $d('.pl-list').innerHTML = a.modelos.map(m => `<button class="btn" data-m="${esc(m.id)}" title="${esc(m.nota || '')}">${esc(m.nome)}</button>`).join('');
    d.querySelectorAll('.pl-list [data-m]').forEach(b => b.onclick = () => pickModel(fnModelo(b.dataset.m)));
  };
  const setTab = t => {
    d.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
    const mod = t === 'modelos';
    $d('.pl-models').hidden = !mod; $d('.pl-free').hidden = mod; $d('.pl-help').hidden = mod; $d('.pl-anim').hidden = !mod;
    $d('.pl-xhint').hidden = mod;
    if (mod) { showArea(cfg.plotArea); if (!model) pickModel(FN_AREAS.find(a => a.id === cfg.plotArea)?.modelos[0] || FN_AREAS[0].modelos[0]); }
    else { model = null; vals = {}; paramsUI(); $d('.pl-nota').hidden = true; inp.value = cfg.lastPlot || ultimo; $d('#plA').value = $d('#plB').value = ''; check(); }
  };
  d.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => setTab(b.dataset.tab));
  d.querySelectorAll('[data-area]').forEach(b => b.onclick = () => showArea(b.dataset.area));
  const close = () => { d.close(); d.remove(); };
  d.querySelectorAll('[data-a="x"]').forEach(b => b.onclick = close);

  $d('[data-a="ok"]').onclick = () => {
    if (!check()) return;
    const expr = inp.value.trim(), f = compileFn(expr, opts());
    const a = parseFloat($d('#plA').value), b = parseFloat($d('#plB').value);
    const axes = $d('#plAxes').checked, z = S.view.zoom;
    let fr;
    if (model) {
      const x0 = isFinite(a) ? a : model.x[0], x1 = isFinite(b) ? b : model.x[1];
      if (!(x1 > x0)) { err.textContent = 'O fim do intervalo precisa ser maior que o início.'; return; }
      // A faixa inclui os parâmetros atuais e o envelope amostrado da animação.
      const yr = faixaY(f, [x0, x1], vals);
      if (model.y) { yr[0] = Math.min(yr[0], model.y[0]); yr[1] = Math.max(yr[1], model.y[1]); }
      const p = model.params.find(p => p.n === $d('#plAnimP').value);
      if (p) for (let k = 0; k <= 20; k++) {
        const r = faixaY(f, [x0, x1], { ...vals, [p.n]: p.min + (p.max - p.min) * k / 20 });
        yr[0] = Math.min(yr[0], r[0]); yr[1] = Math.max(yr[1], r[1]);
      }
      fr = fitFrame(plotArea(), [x0, x1], yr);
    } else if (isCart && !axes) {
      fr = cartesianFrame();   // escala e origem vêm da folha plano cartesiano
    } else {
      const r = plotArea(), cell = CELL * (PAPER_SIZE[bg.size] || 1) * 2;
      const ox = r.x + r.w / 2, oy = r.y + r.h / 2;
      fr = { ox, oy, cell, xmin: (r.x - ox) / cell, xmax: (r.x + r.w - ox) / cell, ymin: (oy - r.y - r.h) / cell, ymax: (oy - r.y) / cell };
    }
    const xmin = isFinite(a) ? a : fr.xmin, xmax = isFinite(b) ? b : fr.xmax;
    if (!(xmax > xmin)) { err.textContent = 'O fim do intervalo precisa ser maior que o início.'; return; }
    const ink = currentInk(), color = inkShown(ink.color) === '#ffffff' && !R.isDark(bg.color) ? '#000000' : ink.color;
    const width = Math.max(2.5, ink.width) / z;
    const animP = model && $d('#plAnimP').value ? model.params.find(p => p.n === $d('#plAnimP').value) : null;
    const curva = animP ? [] : plotStrokes(f, { ...fr, xmin, xmax, color, width, id: newId, valores: vals }).map(s => ({ ...s, plot: expr }));
    if (!animP && !curva.length) { err.textContent = 'A função não tem pontos visíveis nesse intervalo.'; return; }
    const novos = [...curva];
    if (axes) {
      const meas = document.createElement('canvas').getContext('2d');
      const medir = (t, s) => { meas.font = `${s}px "Segoe UI"`; return meas.measureText(t).width; };
      novos.unshift(...axesStrokes(fr, { color: R.isDark(bg.color) ? '#ffffff' : '#000000', width: 1.6 / z, id: newId, rotulos: true, size: 13 / z, font: 'Segoe UI', medir,
        eixoX: model?.eixoX, eixoY: model?.eixoY }));
    }
    if ($d('#plLabel').checked && curva.length) {
      // rótulo perto do ponto final da curva
      const ult = curva[curva.length - 1].pts, lx = ult[ult.length - 3], ly = ult[ult.length - 2];
      const size = 26 / z, meas = document.createElement('canvas').getContext('2d');
      const text = 'y = ' + expr.replace(/\*/g, '·').replace(/-/g, '−').replace(/\^2(?![\d.,])/g, '²').replace(/\^3(?![\d.,])/g, '³');
      meas.font = `${size}px "Segoe Script"`;
      novos.push({ id: newId(), type: 'text', x: lx + 8 / z, y: ly - size * 1.4, text, color, size, font: 'Segoe Script', w: meas.measureText(text).width + 4 });
    }
    // curva, eixos e rótulo entram agrupados (movem juntos; Desagrupar separa; a borracha apaga cada parte)
    const grp = novos.length > 1 ? newId() : null;
    const itens = grp ? novos.map(i => ({ ...i, grp })) : novos;
    if (!model) { cfg.lastPlot = expr; saveCfg(); }
    if (itens.length) {
      commit([...S.items, ...itens]);
      sel = new Set(itens.map(i => i.id));
      setTool('select');
      scheduleSave();
    }
    close();
    if (animP) startPlotAnim(f, { ...fr, xmin, xmax }, vals, animP, color, width, grp);
  };
  d.showModal();
  setTab(cfg.plotTab === 'modelos' ? 'modelos' : 'livre');
  d.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => { cfg.plotTab = b.dataset.tab; saveCfg(); }));
  inp.focus(); inp.select();
  check();
}
