// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
//! F8 (01/12/2026): a janela que mostra a instalação e a atualização. Antes, do OK da pergunta (ou do "Baixar e
//! instalar" do Sobre) até a tela de abertura da versão nova, nada aparecia: o instalador trabalhava escondido. Esta
//! janela, no estilo da tela de abertura (abertura.rs: Win32 puro, sem WebView e sem crate nova), mostra a etapa, a
//! barra (com o % só onde ele é de verdade: a cópia dos arquivos), o Cancelar só onde é seguro e, se algo der errado,
//! o que aconteceu, com "Abrir o Giz Livre" e "Fechar". Na hora de abrir, ela só sai quando a janela da versão nova
//! aparece: não fica instante vazio.
//! Roda numa thread própria; quem instala só chama etapa(), cancelou(), escolher() e fechar().
use std::ffi::c_void;
use std::io::Write;
use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::instalacao::largo;

/// A classe da janela: o servidor procura por ela para saber que o instalador já está na tela (o Sobre só fecha a
/// lousa depois disso) e o filme da instalação a reconhece.
pub const CLASSE: &str = "GizLivreInstalacao";

/// Os botões que aparecem embaixo.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Botoes { Nenhum, Cancelar, CancelarDesligado, Ok, Fechar, AbrirFechar }

/// O que a pessoa escolheu.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Escolha { Nada, Cancelar, Ok, Abrir, Fechar }

struct Estado {
    titulo: String,
    subtitulo: String,
    texto: String,
    /// None: sem fim conhecido (um trecho passa pelo trilho); Some(f): a barra cheia até f (0 a 1)
    fracao: Option<f32>,
    barra: bool,
    botoes: Botoes,
}

static ESTADO: Mutex<Option<Estado>> = Mutex::new(None);
static JANELA: AtomicIsize = AtomicIsize::new(0);
static ESCOLHA: AtomicU32 = AtomicU32::new(0);
static PASSO: AtomicU32 = AtomicU32::new(0);
static ESCALA: AtomicU32 = AtomicU32::new(96);

const LARGURA: i32 = 480;
const ALTURA: i32 = 250;
const BRANCO: u32 = 0x00FF_FFFF;
const BORDA: u32 = 0x00D0_D0D0;
const TRILHO: u32 = 0x00E6_E6E6;
const DESTAQUE: u32 = 0x00BD_6C0F;
const TEXTO: u32 = 0x0024_2424;
const CINZA: u32 = 0x0061_6161;

const ID_CANCELAR: usize = 101;
const ID_OK: usize = 102;
const ID_ABRIR: usize = 103;
const ID_FECHAR: usize = 104;

const WM_DESTROY: u32 = 0x0002;
const WM_PAINT: u32 = 0x000F;
const WM_CLOSE: u32 = 0x0010;
const WM_ERASEBKGND: u32 = 0x0014;
const WM_SETFONT: u32 = 0x0030;
const WM_COMMAND: u32 = 0x0111;
const WM_TIMER: u32 = 0x0113;
const WM_CTLCOLORBTN: u32 = 0x0135;
const WM_APP_ESTADO: u32 = 0x8001;

#[repr(C)]
struct ClasseJanela { tam: u32, estilo: u32, proc_: unsafe extern "system" fn(isize, u32, usize, isize) -> isize,
    extra_classe: i32, extra_janela: i32, instancia: isize, icone: isize, cursor: isize, fundo: isize,
    menu: *const u16, nome: *const u16, icone_pequeno: isize }
#[repr(C)]
struct Mensagem { hwnd: isize, msg: u32, w: usize, l: isize, tempo: u32, x: i32, y: i32, privado: u32 }
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Retangulo { esq: i32, topo: i32, dir: i32, baixo: i32 }
#[repr(C)]
struct Pintura { hdc: isize, apagar: i32, rc: Retangulo, restaurar: i32, incremento: i32, reservado: [u8; 32] }
#[repr(C)]
struct InfoMonitor { tam: u32, monitor: Retangulo, trabalho: Retangulo, flags: u32 }
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Ponto { x: i32, y: i32 }

#[link(name = "user32")]
extern "system" {
    fn RegisterClassExW(c: *const ClasseJanela) -> u16;
    fn CreateWindowExW(ex: u32, classe: *const u16, titulo: *const u16, estilo: u32, x: i32, y: i32, l: i32, a: i32,
        pai: isize, menu: isize, inst: isize, p: *const c_void) -> isize;
    fn DefWindowProcW(h: isize, m: u32, w: usize, l: isize) -> isize;
    fn GetMessageW(m: *mut Mensagem, h: isize, min: u32, max: u32) -> i32;
    fn TranslateMessage(m: *const Mensagem) -> i32;
    fn DispatchMessageW(m: *const Mensagem) -> isize;
    fn IsDialogMessageW(h: isize, m: *const Mensagem) -> i32;
    fn PostMessageW(h: isize, m: u32, w: usize, l: isize) -> i32;
    fn SendMessageW(h: isize, m: u32, w: usize, l: isize) -> isize;
    fn DestroyWindow(h: isize) -> i32;
    fn PostQuitMessage(c: i32);
    fn ShowWindow(h: isize, c: i32) -> i32;
    fn EnableWindow(h: isize, sim: i32) -> i32;
    fn UpdateWindow(h: isize) -> i32;
    fn SetForegroundWindow(h: isize) -> i32;
    fn SetFocus(h: isize) -> isize;
    fn GetDlgItem(h: isize, id: i32) -> isize;
    fn MoveWindow(h: isize, x: i32, y: i32, l: i32, a: i32, repintar: i32) -> i32;
    fn BeginPaint(h: isize, p: *mut Pintura) -> isize;
    fn EndPaint(h: isize, p: *const Pintura) -> i32;
    fn FillRect(hdc: isize, r: *const Retangulo, pincel: isize) -> i32;
    fn DrawTextW(hdc: isize, t: *const u16, n: i32, r: *mut Retangulo, f: u32) -> i32;
    fn SetTimer(h: isize, id: usize, ms: u32, f: *const c_void) -> usize;
    fn KillTimer(h: isize, id: usize) -> i32;
    fn InvalidateRect(h: isize, r: *const Retangulo, apagar: i32) -> i32;
    fn LoadImageW(inst: isize, nome: *const u16, tipo: u32, l: i32, a: i32, f: u32) -> isize;
    fn DrawIconEx(hdc: isize, x: i32, y: i32, icone: isize, l: i32, a: i32, passo: u32, pincel: isize, f: u32) -> i32;
    fn DestroyIcon(i: isize) -> i32;
    fn GetDpiForSystem() -> u32;
    fn GetCursorPos(p: *mut Ponto) -> i32;
    fn MonitorFromPoint(p: Ponto, f: u32) -> isize;
    fn GetMonitorInfoW(m: isize, i: *mut InfoMonitor) -> i32;
    fn GetClientRect(h: isize, r: *mut Retangulo) -> i32;
    fn LoadCursorW(inst: isize, nome: *const u16) -> isize;
    fn EnumWindows(f: unsafe extern "system" fn(isize, isize) -> i32, p: isize) -> i32;
    fn GetWindowThreadProcessId(h: isize, pid: *mut u32) -> u32;
    fn GetClassNameW(h: isize, nome: *mut u16, tam: i32) -> i32;
    fn IsWindowVisible(h: isize) -> i32;
}
#[link(name = "gdi32")]
extern "system" {
    fn CreateSolidBrush(cor: u32) -> isize;
    fn DeleteObject(o: isize) -> i32;
    fn SelectObject(hdc: isize, o: isize) -> isize;
    fn SetBkMode(hdc: isize, m: i32) -> i32;
    fn SetTextColor(hdc: isize, c: u32) -> u32;
    fn CreateFontW(a: i32, l: i32, esc: i32, ori: i32, peso: i32, it: u32, sub: u32, ris: u32, cs: u32, prec: u32,
        clip: u32, qual: u32, fam: u32, nome: *const u16) -> isize;
    fn CreateCompatibleDC(hdc: isize) -> isize;
    fn CreateCompatibleBitmap(hdc: isize, l: i32, a: i32) -> isize;
    fn BitBlt(d: isize, x: i32, y: i32, l: i32, a: i32, o: isize, ox: i32, oy: i32, op: u32) -> i32;
    fn DeleteDC(hdc: isize) -> i32;
    fn GetStockObject(i: i32) -> isize;
}
#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(nome: *const u16) -> isize;
}

fn px(v: i32) -> i32 { v * ESCALA.load(Ordering::Relaxed) as i32 / 96 }

/// Testes sem ninguém na frente (GIZ_SEM_CAIXAS=<arquivo>): o que a janela mostraria vai também para o arquivo, e o que
/// pediria uma escolha responde sozinho, sem esperar clique.
fn arquivo_de_teste() -> Option<std::ffi::OsString> { std::env::var_os("GIZ_SEM_CAIXAS") }
fn anotar_teste(msg: &str) {
    if let Some(arq) = arquivo_de_teste() {
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(arq)
            .and_then(|mut f| writeln!(f, "janela: {}", msg.replace('\n', " ")));
    }
}

/// Abre a janela (se ainda não está aberta) e espera até ela estar na tela, no máximo 2 s: quem chama segue sabendo
/// que a pessoa já vê alguma coisa.
pub fn abrir(titulo: &str, subtitulo: &str) {
    anotar_teste(&format!("{titulo} ({subtitulo})"));
    *ESTADO.lock().unwrap() = Some(Estado { titulo: titulo.into(), subtitulo: subtitulo.into(),
        texto: "Preparando…".into(), fracao: Some(0.0), barra: true, botoes: Botoes::Nenhum });
    if aberta() { avisar_mudanca(); return; }
    ESCOLHA.store(0, Ordering::SeqCst);
    std::thread::spawn(|| unsafe { laco() });
    let inicio = Instant::now();
    while !aberta() && inicio.elapsed() < Duration::from_secs(2) { std::thread::sleep(Duration::from_millis(10)); }
}

pub fn aberta() -> bool { JANELA.load(Ordering::SeqCst) != 0 }

fn avisar_mudanca() {
    let h = JANELA.load(Ordering::SeqCst);
    if h != 0 { unsafe { PostMessageW(h, WM_APP_ESTADO, 0, 0); } }
}

/// Muda o texto, a barra e os botões. `fracao` None: barra sem fim conhecido (nada de % inventado).
pub fn etapa(texto: &str, fracao: Option<f32>, botoes: Botoes) {
    let mut g = ESTADO.lock().unwrap();
    let Some(e) = g.as_mut() else { return };
    let mudou_texto = e.texto != texto;
    e.texto = texto.into();
    e.fracao = fracao.map(|f| f.clamp(0.0, 1.0));
    e.barra = true;
    e.botoes = botoes;
    drop(g);
    if mudou_texto && !texto.ends_with('%') { anotar_teste(texto); }
    avisar_mudanca();
}

/// A pessoa clicou em Cancelar?
pub fn cancelou() -> bool { ESCOLHA.load(Ordering::SeqCst) == Escolha::Cancelar as u32 }

/// Mostra uma mensagem (aviso ou erro) com os botões e espera o clique. Sem janela, ou num teste sem ninguém na
/// frente, responde sozinho: Ok, ou Fechar.
pub fn escolher(texto: &str, botoes: Botoes) -> Escolha {
    let padrao = if botoes == Botoes::Ok { Escolha::Ok } else { Escolha::Fechar };
    anotar_teste(texto);
    if !aberta() || arquivo_de_teste().is_some() { return padrao; }
    {
        let mut g = ESTADO.lock().unwrap();
        let Some(e) = g.as_mut() else { return padrao };
        e.texto = texto.into();
        e.barra = false;
        e.botoes = botoes;
    }
    ESCOLHA.store(0, Ordering::SeqCst);
    avisar_mudanca();
    loop {
        match ESCOLHA.load(Ordering::SeqCst) {
            x if x == Escolha::Ok as u32 => return Escolha::Ok,
            x if x == Escolha::Abrir as u32 => return Escolha::Abrir,
            x if x == Escolha::Fechar as u32 => return Escolha::Fechar,
            _ => {}
        }
        if !aberta() { return padrao; }
        std::thread::sleep(Duration::from_millis(30));
    }
}

/// Fecha a janela. Pode ser chamada mais de uma vez.
pub fn fechar() {
    let h = JANELA.swap(0, Ordering::SeqCst);
    if h != 0 { unsafe { PostMessageW(h, WM_CLOSE, 0, 0); } }
}

/// Espera aparecer uma janela do processo `pid` (a tela de abertura dele ou a lousa), no máximo `limite`. A janela de
/// instalação só sai depois disso: entre ela e a versão nova não fica instante sem nada na tela.
pub fn esperar_janela_de(pid: u32, limite: Duration) -> bool {
    struct Busca { pid: u32, achou: bool }
    unsafe extern "system" fn cada(h: isize, p: isize) -> i32 {
        let b = &mut *(p as *mut Busca);
        let mut dono = 0u32;
        GetWindowThreadProcessId(h, &mut dono);
        if dono == b.pid && IsWindowVisible(h) != 0 {
            let mut c = [0u16; 64];
            let n = GetClassNameW(h, c.as_mut_ptr(), 64);
            let classe = String::from_utf16_lossy(&c[..n.max(0) as usize]);
            if classe == "GizLivreAbertura" || classe == "Tauri Window" { b.achou = true; return 0; }
        }
        1
    }
    let inicio = Instant::now();
    while inicio.elapsed() < limite {
        let mut b = Busca { pid, achou: false };
        unsafe { EnumWindows(cada, &mut b as *mut Busca as isize); }
        if b.achou { return true; }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

unsafe fn laco() {
    let inst = GetModuleHandleW(std::ptr::null());
    ESCALA.store(GetDpiForSystem().max(96), Ordering::Relaxed);
    let nome = largo(CLASSE);
    let icone = LoadImageW(inst, 32512 as *const u16, 1, 0, 0, 0x40 /* LR_DEFAULTSIZE */);
    let c = ClasseJanela { tam: std::mem::size_of::<ClasseJanela>() as u32, estilo: 0x0002_0000 /* CS_DROPSHADOW */,
        proc_: processar, extra_classe: 0, extra_janela: 0, instancia: inst, icone,
        cursor: LoadCursorW(0, 32512 as *const u16 /* IDC_ARROW */), fundo: 0, menu: std::ptr::null(),
        nome: nome.as_ptr(), icone_pequeno: icone };
    RegisterClassExW(&c);
    let (l, a) = (px(LARGURA), px(ALTURA));
    // na tela onde está o ponteiro (onde a pessoa clicou)
    let mut p = Ponto::default();
    GetCursorPos(&mut p);
    let m = MonitorFromPoint(p, 1 /* MONITOR_DEFAULTTOPRIMARY */);
    let mut info = InfoMonitor { tam: std::mem::size_of::<InfoMonitor>() as u32, monitor: Retangulo::default(), trabalho: Retangulo::default(), flags: 0 };
    let t = if GetMonitorInfoW(m, &mut info) != 0 { info.trabalho } else { Retangulo { esq: 0, topo: 0, dir: 1280, baixo: 800 } };
    let x = t.esq + (t.dir - t.esq - l) / 2;
    let y = t.topo + (t.baixo - t.topo - a) / 2;
    let titulo = ESTADO.lock().unwrap().as_ref().map(|e| e.titulo.clone()).unwrap_or_else(|| "Giz Livre".into());
    // WS_POPUP | WS_CLIPCHILDREN; WS_EX_TOPMOST e WS_EX_APPWINDOW (com botão na barra de tarefas: a instalação pode
    // demorar, e a pessoa acha a janela por ali)
    let h = CreateWindowExW(0x0000_0008 | 0x0004_0000, nome.as_ptr(), largo(&titulo).as_ptr(), 0x8000_0000 | 0x0200_0000,
        x, y, l, a, 0, 0, inst, std::ptr::null());
    if h == 0 { return; }
    let fonte = CreateFontW(-px(12), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, largo("Segoe UI").as_ptr());
    for (id, rotulo) in [(ID_CANCELAR, "Cancelar"), (ID_OK, "OK"), (ID_ABRIR, "Abrir o Giz Livre"), (ID_FECHAR, "Fechar")] {
        // BUTTON: WS_CHILD | WS_TABSTOP | BS_PUSHBUTTON (nasce escondido; organizar() mostra os da vez)
        let b = CreateWindowExW(0, largo("BUTTON").as_ptr(), largo(rotulo).as_ptr(), 0x4000_0000 | 0x0001_0000,
            0, 0, 10, 10, h, id as isize, inst, std::ptr::null());
        SendMessageW(b, WM_SETFONT, fonte as usize, 0);
    }
    organizar(h);
    JANELA.store(h, Ordering::SeqCst);
    ShowWindow(h, 5 /* SW_SHOW */);
    UpdateWindow(h);
    SetForegroundWindow(h);
    SetTimer(h, 1, 30, std::ptr::null());   // a barra sem fim conhecido anda
    let mut msg: Mensagem = std::mem::zeroed();
    while GetMessageW(&mut msg, 0, 0, 0) > 0 {
        if IsDialogMessageW(h, &msg) != 0 { continue; }   // Tab, Enter e Esc nos botões
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    DeleteObject(fonte);
}

/// Mostra só os botões da vez, alinhados à direita embaixo, e põe o foco no principal.
unsafe fn organizar(h: isize) {
    let botoes = ESTADO.lock().unwrap().as_ref().map(|e| e.botoes).unwrap_or(Botoes::Nenhum);
    let lista: &[(usize, i32)] = match botoes {
        Botoes::Nenhum => &[],
        Botoes::Cancelar | Botoes::CancelarDesligado => &[(ID_CANCELAR, 100)],
        Botoes::Ok => &[(ID_OK, 100)],
        Botoes::Fechar => &[(ID_FECHAR, 100)],
        Botoes::AbrirFechar => &[(ID_ABRIR, 150), (ID_FECHAR, 100)],
    };
    for id in [ID_CANCELAR, ID_OK, ID_ABRIR, ID_FECHAR] { ShowWindow(GetDlgItem(h, id as i32), 0); }
    let mut dir = px(LARGURA - 28);
    let topo = px(ALTURA - 28 - 32);
    for &(id, larg) in lista.iter().rev() {
        let b = GetDlgItem(h, id as i32);
        dir -= px(larg);
        MoveWindow(b, dir, topo, px(larg), px(32), 1);
        EnableWindow(b, (botoes != Botoes::CancelarDesligado) as i32);
        ShowWindow(b, 5);
        dir -= px(8);
    }
    if let Some(&(id, _)) = lista.first() {
        if botoes != Botoes::CancelarDesligado && botoes != Botoes::Cancelar { SetFocus(GetDlgItem(h, id as i32)); }
    }
}

unsafe extern "system" fn processar(h: isize, m: u32, w: usize, l: isize) -> isize {
    match m {
        WM_ERASEBKGND => 1,
        WM_PAINT => { pintar(h); 0 }
        WM_TIMER => {
            let sem_fim = ESTADO.lock().unwrap().as_ref().is_some_and(|e| e.barra && e.fracao.is_none());
            if sem_fim { PASSO.fetch_add(1, Ordering::Relaxed); InvalidateRect(h, std::ptr::null(), 0); }
            0
        }
        WM_APP_ESTADO => { organizar(h); InvalidateRect(h, std::ptr::null(), 0); 0 }
        WM_COMMAND => {
            let escolha = match w & 0xFFFF {
                ID_CANCELAR => Escolha::Cancelar,
                ID_OK => Escolha::Ok,
                ID_ABRIR => Escolha::Abrir,
                ID_FECHAR => Escolha::Fechar,
                2 /* IDCANCEL: Esc */ => {
                    let b = ESTADO.lock().unwrap().as_ref().map(|e| e.botoes).unwrap_or(Botoes::Nenhum);
                    match b { Botoes::Cancelar => Escolha::Cancelar, Botoes::Ok => Escolha::Ok,
                        Botoes::Fechar | Botoes::AbrirFechar => Escolha::Fechar, _ => Escolha::Nada }
                }
                _ => Escolha::Nada,
            };
            if escolha == Escolha::Cancelar {
                // o Cancelar vale uma vez: o botão se apaga e o texto diz o que está acontecendo
                if let Some(e) = ESTADO.lock().unwrap().as_mut() { e.texto = "Cancelando…".into(); e.botoes = Botoes::CancelarDesligado; }
                organizar(h);
                InvalidateRect(h, std::ptr::null(), 0);
            }
            if escolha != Escolha::Nada { ESCOLHA.store(escolha as u32, Ordering::SeqCst); }
            0
        }
        WM_CTLCOLORBTN => GetStockObject(0 /* WHITE_BRUSH */),
        WM_CLOSE => { KillTimer(h, 1); DestroyWindow(h); 0 }
        WM_DESTROY => { JANELA.store(0, Ordering::SeqCst); PostQuitMessage(0); 0 }
        _ => DefWindowProcW(h, m, w, l),
    }
}

unsafe fn retangulo(hdc: isize, r: Retangulo, cor: u32) {
    let p = CreateSolidBrush(cor);
    FillRect(hdc, &r, p);
    DeleteObject(p);
}

unsafe fn texto(hdc: isize, t: &str, r: Retangulo, tam: i32, peso: i32, cor: u32, varias_linhas: bool) {
    let f = CreateFontW(-px(tam), 0, 0, 0, peso, 0, 0, 0, 1, 0, 0, 5, 0, largo("Segoe UI").as_ptr());
    let antiga = SelectObject(hdc, f);
    SetTextColor(hdc, cor);
    let mut r = r;
    let w = largo(t);
    // uma linha: SINGLELINE | VCENTER | END_ELLIPSIS; várias: WORDBREAK | END_ELLIPSIS
    let jeito = if varias_linhas { 0x0000_0010 | 0x0000_8000 } else { 0x0000_0020 | 0x0000_0004 | 0x0000_8000 };
    DrawTextW(hdc, w.as_ptr(), (w.len() - 1) as i32, &mut r, jeito);
    SelectObject(hdc, antiga);
    DeleteObject(f);
}

unsafe fn pintar(h: isize) {
    let mut ps: Pintura = std::mem::zeroed();
    let tela = BeginPaint(h, &mut ps);
    let mut rc = Retangulo::default();
    GetClientRect(h, &mut rc);
    let (l, a) = (rc.dir, rc.baixo);
    let dc = CreateCompatibleDC(tela);
    let bmp = CreateCompatibleBitmap(tela, l, a);
    let antiga = SelectObject(dc, bmp);
    retangulo(dc, rc, BORDA);
    retangulo(dc, Retangulo { esq: 1, topo: 1, dir: l - 1, baixo: a - 1 }, BRANCO);
    SetBkMode(dc, 1);
    let (titulo, subtitulo, msg, fracao, barra) = ESTADO.lock().unwrap().as_ref()
        .map(|e| (e.titulo.clone(), e.subtitulo.clone(), e.texto.clone(), e.fracao, e.barra))
        .unwrap_or_default();
    let lado = px(48);
    let (mx, my) = (px(28), px(28));
    let icone = LoadImageW(GetModuleHandleW(std::ptr::null()), 32512 as *const u16, 1, lado, lado, 0);
    if icone != 0 { DrawIconEx(dc, mx, my, icone, lado, lado, 0, 0, 3); DestroyIcon(icone); }
    let tx = mx + lado + px(16);
    texto(dc, &titulo, Retangulo { esq: tx, topo: my - px(4), dir: l - mx, baixo: my + px(28) }, 20, 600, TEXTO, false);
    texto(dc, &subtitulo, Retangulo { esq: tx, topo: my + px(28), dir: l - mx, baixo: my + px(48) }, 12, 400, CINZA, false);
    let topo_msg = px(96);
    let fim_msg = if barra { px(150) } else { a - px(72) };
    texto(dc, &msg, Retangulo { esq: mx, topo: topo_msg, dir: l - mx, baixo: fim_msg }, 12, 400, TEXTO, true);
    if barra {
        let (bx, bl, by, ba) = (mx, l - 2 * mx, px(160), px(4));
        retangulo(dc, Retangulo { esq: bx, topo: by, dir: bx + bl, baixo: by + ba }, TRILHO);
        match fracao {
            Some(f) => {
                let d = bx + (bl as f32 * f) as i32;
                if d > bx { retangulo(dc, Retangulo { esq: bx, topo: by, dir: d, baixo: by + ba }, DESTAQUE); }
            }
            None => {
                let trecho = bl / 3;
                let pos = (PASSO.load(Ordering::Relaxed) as i32 * px(6)) % (bl + trecho) - trecho;
                let (e, d) = ((bx + pos).max(bx), (bx + pos + trecho).min(bx + bl));
                if d > e { retangulo(dc, Retangulo { esq: e, topo: by, dir: d, baixo: by + ba }, DESTAQUE); }
            }
        }
    }
    BitBlt(tela, 0, 0, l, a, dc, 0, 0, 0x00CC_0020);
    SelectObject(dc, antiga);
    DeleteObject(bmp);
    DeleteDC(dc);
    EndPaint(h, &ps);
}
