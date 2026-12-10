// Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
// Instalação sem instalador (P60): o Instalar-GizLivre-<versão>.exe é o próprio GizLivre.exe com o pacote do
// programa dentro (Python embutido oficial e o servidor, scripts/montar_janela.py). Aberto sozinho (da pasta Downloads),
// pergunta se instala; então tira a versão aberta, copia tudo para %LOCALAPPDATA%\Programs\Giz Livre (a mesma pasta do
// Inno Setup até a 1.16), cria os atalhos com o AppUserModelID da janela e se registra em Aplicativos instalados, na
// mesma chave do Inno, para tomar o lugar daquela instalação. Não pede administrador e não toca fora da conta.
// Os VirusTotal de 29/10/2026 deram alertas para o Inno (4), o NSIS (2) e o exe do PyInstaller (2); o zip, 0.
// Linha de comando:
//   --instalar (ou /S, /SILENT, /VERYSILENT, as opções que o Sobre das versões 1.x passa ao instalador): em silêncio;
//   --reabrir (ou /reabrir=1): abre o programa instalado no fim; /LOG=<arquivo>: anota os passos ali;
//   --desinstalar [--silencioso]: chamado por Aplicativos instalados; os quadros ficam.
// Modelo: src-tauri/src/instalacao.rs do Bancada Livre (Simulador portas).
use std::ffi::c_void;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const VERSAO: &str = env!("CARGO_PKG_VERSION");
/// Chave de desinstalação do Inno Setup (AppId do lousa.iss), dentro de HKCU: a instalação própria toma o lugar dela.
pub const CHAVE: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{6F1B6C2E-4D7A-4E2B-9B8D-3A5C1E7F0A21}_is1";
const EXE: &str = "GizLivre.exe";
const ATALHO: &str = "Giz Livre.lnk";
const ATALHO_DESINSTALAR: &str = "Desinstalar o Giz Livre.lnk";   // criado pelo Inno Setup
/// O pacote do programa (zip), posto aqui pelo build.rs; vazio num build de desenvolvimento.
static PACOTE: &[u8] = include_bytes!(env!("GIZ_PACOTE_ARQ"));
/// O que o pacote põe na pasta do programa (tudo é apagado e posto de novo a cada instalação)
const DO_PACOTE: [&str; 11] = ["python", "servidor", "licencas", "LICENSE", "THIRD-PARTY-NOTICES.md", "THIRD-PARTY-NOTICES-JANELA.md", "README.md",
    "AUTORES.md", "GUIA-DE-USO.md", "LICENCA-traducao-pt-BR.md", "icones"];
// restos da instalação do Inno Setup e do PyInstaller (até a 1.16); só estes nomes são apagados
const RESTOS: [&str; 4] = ["unins000.exe", "unins000.dat", "unins000.msg", "_internal"];

/// Onde a instalação fica. Os testes usam pastas e chave próprias.
pub struct Destino {
    pub programa: PathBuf,
    pub menu: PathBuf,
    pub area: PathBuf,
    pub chave: String,
}

impl Destino {
    pub fn da_conta() -> Option<Destino> {
        // teste de ponta a ponta (tests/instalacao_propria.mjs): tudo numa pasta à parte, com chave à parte, sem tocar
        // na instalação de verdade desta conta
        if let Some(base) = std::env::var_os("GIZ_TESTE_INSTALACAO").map(PathBuf::from) {
            return Some(Destino { programa: base.join("Programs").join("Giz Livre"), menu: base.join("Menu"),
                area: base.join("Area"), chave: r"Software\GizLivreTeste\Instalacao".to_string() });
        }
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)?;
        Some(Destino {
            programa: local.join("Programs").join("Giz Livre"),
            menu: pasta_conhecida(&FOLDERID_PROGRAMS)?,
            area: pasta_conhecida(&FOLDERID_DESKTOP)?,
            chave: CHAVE.to_string(),
        })
    }
    pub fn exe(&self) -> PathBuf { self.programa.join(EXE) }
}

/// O programa montado está ao lado deste exe (instalado ou portátil)? Senão, este exe é o instalador.
pub fn programa_ao_lado() -> bool {
    let Some(pasta) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) else { return false };
    pasta.join("python").join("pythonw.exe").exists() && pasta.join("servidor").join("server.py").exists()
}

pub fn tem_pacote() -> bool { PACOTE.len() > 100 }

/// Pasta de instalação (rodada 3 do VirusTotal, 29/10/2026): o exe vai sem nada dentro, numa pasta com python\,
/// servidor\ e o arquivo-marca instalar.txt; aberto dali, pergunta se instala e copia a própria pasta. Sem a marca
/// (portátil, pasta de teste, a instalada), só abre o programa.
pub const MARCA_INSTALAR: &str = "instalar.txt";
pub fn pasta_para_instalar() -> bool {
    let (Ok(exe), Some(destino)) = (std::env::current_exe(), Destino::da_conta()) else { return false };
    programa_ao_lado() && exe.parent().is_some_and(|p| p.join(MARCA_INSTALAR).exists()) && !mesmo_arquivo(&exe, &destino.exe())
}

// ---- F8: acompanhar a instalação (janela de progresso) ----
/// As etapas da instalação, na ordem.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Etapa { Copiando, Fechando, Trocando, Atalhos }

/// Quem acompanha a instalação: a janela de progresso (instalando.rs) ou ninguém (`()`, nos testes e no modo
/// silencioso de verdade). `cancelado` só é consultado onde parar é seguro: na cópia para o preparo e na espera do Giz
/// aberto fechar; na troca, nos atalhos e no registro, nunca.
pub trait Acompanhar {
    fn etapa(&self, _e: Etapa) {}
    /// bytes copiados até agora e o total da cópia
    fn copiado(&self, _feito: u64, _total: u64) {}
    /// quantos processos do Giz aberto vão ser fechados (0: nenhum aberto)
    fn fechando(&self, _n: usize) {}
    fn cancelado(&self) -> bool { false }
}
impl Acompanhar for () {}

pub const CANCELADO: &str = "A instalação foi cancelada. Nada foi mudado.";
fn erro_cancelado() -> io::Error { io::Error::new(io::ErrorKind::Interrupted, CANCELADO) }
pub fn foi_cancelado(e: &io::Error) -> bool { e.kind() == io::ErrorKind::Interrupted && e.to_string() == CANCELADO }

// D6: depois da troca, a versão nova já está no lugar e conferida; atalho ou registro que falham viram aviso (com o
// que faltou e como resolver), não erro de instalação
pub const AVISO_MENU: &str = "O Giz Livre foi instalado, mas o atalho do menu Iniciar não foi criado. Para abrir, use \
    o atalho da Área de Trabalho. Para criar o atalho, rode de novo o mesmo arquivo de instalação.";
pub const AVISO_AREA: &str = "O Giz Livre foi instalado, mas o atalho da Área de Trabalho não foi criado. Para abrir, \
    procure \"Giz Livre\" no menu Iniciar.";
pub const AVISO_REGISTRO: &str = "O Giz Livre foi instalado e funciona, mas não entrou na lista de Aplicativos \
    instalados do Windows. Para corrigir, rode de novo o mesmo arquivo de instalação.";

/// Copia um arquivo em blocos, contando o andamento e parando se pedirem para cancelar.
fn copiar_arquivo(de: &mut dyn io::Read, para: &Path, feito: &mut u64, total: u64, ac: &dyn Acompanhar) -> io::Result<u64> {
    let mut saida = fs::File::create(para)?;
    let mut buf = vec![0u8; 1 << 20];
    let mut n = 0u64;
    loop {
        if ac.cancelado() { return Err(erro_cancelado()); }
        let lido = de.read(&mut buf)?;
        if lido == 0 { break; }
        saida.write_all(&buf[..lido])?;
        n += lido as u64;
        *feito += lido as u64;
        ac.copiado(*feito, total);
    }
    Ok(n)
}

fn copiar_arvore(de: &Path, para: &Path, feito: &mut u64, total: u64, ac: &dyn Acompanhar) -> io::Result<u64> {
    if de.is_dir() {
        fs::create_dir_all(para)?;
        let mut soma = 0;
        for item in fs::read_dir(de)? {
            let item = item?;
            soma += copiar_arvore(&item.path(), &para.join(item.file_name()), feito, total, ac)?;
        }
        Ok(soma)
    } else {
        copiar_arquivo(&mut fs::File::open(de)?, para, feito, total, ac)
    }
}

pub struct Registro(Option<fs::File>);
impl Registro {
    fn abrir() -> Registro {
        let arq = std::env::args().find_map(|a| a.strip_prefix("/LOG=").map(PathBuf::from));
        Registro(arq.and_then(|a| fs::OpenOptions::new().create(true).append(true).open(a).ok()))
    }
    fn anotar(&mut self, msg: &str) {
        if let Some(f) = &mut self.0 { let _ = writeln!(f, "{msg}"); }
    }
}

/// D2 do F8: a instalação mostra a janela de progresso com o /SILENT, que é o que o Sobre de todas as versões passa ao
/// instalador da versão nova. O /VERYSILENT e o --instalar (winget, testes, VM) continuam sem janela nenhuma.
pub fn mostra_janela_de_progresso(args: &[String]) -> bool {
    let tem = |a: &str| args.iter().any(|x| x.eq_ignore_ascii_case(a));
    tem("/SILENT") && !tem("/VERYSILENT") && !tem("--instalar")
}

/// A janela de progresso acompanhando a instalação (instalando.rs). Textos curtos, no tom do professor; % só na cópia,
/// que é a única etapa com andamento de verdade.
#[derive(Default)]
struct NaJanela { pct: std::cell::Cell<i32>, fechou: std::cell::Cell<bool> }

impl Acompanhar for NaJanela {
    fn etapa(&self, e: Etapa) {
        use crate::instalando::{etapa, Botoes};
        match e {
            Etapa::Copiando => etapa("Copiando os arquivos…", Some(0.0), Botoes::Cancelar),
            Etapa::Fechando => {}   // só se houver Giz aberto (fechando)
            Etapa::Trocando => etapa("Instalando a versão nova…", Some(0.85), Botoes::CancelarDesligado),
            Etapa::Atalhos => etapa("Criando os atalhos…", Some(0.95), Botoes::CancelarDesligado),
        }
    }
    fn copiado(&self, feito: u64, total: u64) {
        if total == 0 || crate::instalando::cancelou() { return; }
        let f = (feito as f64 / total as f64).min(1.0);
        let pct = (f * 100.0).floor() as i32;
        if pct == self.pct.get() { return; }
        self.pct.set(pct);
        crate::instalando::etapa(&format!("Copiando os arquivos… {pct}%"), Some(0.75 * f as f32), crate::instalando::Botoes::Cancelar);
    }
    fn fechando(&self, n: usize) {
        if n == 0 { return; }
        self.fechou.set(true);
        // sem %: não se sabe quanto o quadro aberto leva para salvar
        crate::instalando::etapa("Fechando o Giz Livre aberto. Se houver um quadro aberto, ele é salvo antes.", None,
            crate::instalando::Botoes::Cancelar);
    }
    fn cancelado(&self) -> bool { crate::instalando::cancelou() }
}

fn titulo_da_janela(instalada: Option<&str>) -> (String, String) {
    match instalada {
        Some(v) if v != VERSAO => ("Atualizando o Giz Livre".into(), format!("da versão {v} para a {VERSAO}")),
        Some(_) => ("Instalando o Giz Livre".into(), format!("versão {VERSAO}")),
        None => ("Instalando o Giz Livre".into(), format!("versão {VERSAO}")),
    }
}

/// Abre o Giz Livre instalado. Com a janela de progresso na tela, ela passa a dizer "Abrindo o Giz Livre…" e só sai
/// quando a janela da versão nova aparece (no máximo 10 s): entre uma e outra não fica instante vazio.
pub fn abrir_instalado(exe: &Path, args: &[&str]) -> bool {
    let janela = crate::instalando::aberta();
    if janela { crate::instalando::etapa("Abrindo o Giz Livre…", Some(1.0), crate::instalando::Botoes::Nenhum); }
    let mut cmd = std::process::Command::new(exe);
    cmd.args(args).current_dir(exe.parent().unwrap_or(Path::new(".")));
    // teste da atualização (tests/atualizar_da_1_15.mjs): reabre com os quadros de teste, nunca os reais
    if let Some(d) = std::env::var_os("GIZ_TESTE_DADOS") { cmd.arg("--dados").arg(d); }
    let r = cmd.spawn();
    if let (true, Ok(filho)) = (janela, &r) {
        crate::instalando::esperar_janela_de(filho.id(), Duration::from_secs(10));
    }
    crate::instalando::fechar();
    r.is_ok()
}

/// Depois de cancelar ou de um erro: se o Giz Livre estava aberto e foi fechado (por esta instalação ou pelo Sobre,
/// que fecha a lousa antes de chamar o instalador), abre de novo a versão que ficou.
fn reabrir_a_que_ficou(destino: &Destino, fechado: bool) {
    let eu = std::process::id();
    if fechado && destino.exe().exists() && processos_na_pasta(&destino.programa, eu).is_empty() {
        abrir_instalado(&destino.exe(), &[]);
    } else {
        crate::instalando::fechar();
    }
}

/// Opções da linha de comando de instalar e desinstalar. Devolve o código de saída se fez o trabalho.
pub fn comandos() -> Option<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let tem = |a: &str| args.iter().any(|x| x.eq_ignore_ascii_case(a));
    let silencioso = tem("--instalar") || tem("/S") || tem("/SILENT") || tem("/VERYSILENT");
    let reabrir = tem("--reabrir") || tem("/reabrir=1");
    if tem("--desinstalar") {
        let (Ok(atual), Some(destino)) = (std::env::current_exe(), Destino::da_conta()) else { return Some(1) };
        return Some(if desinstalar(&destino, &atual, tem("--silencioso")).is_ok() { 0 } else { 1 });
    }
    if !silencioso { return None; }
    let mut log = Registro::abrir();
    let janela = mostra_janela_de_progresso(&args);
    log.anotar(&format!("Giz Livre {VERSAO}: instalação {}", if janela { "com a janela de progresso" } else { "em silêncio" }));
    let (Ok(atual), Some(destino)) = (std::env::current_exe(), Destino::da_conta()) else { return Some(1) };
    let na_janela = NaJanela::default();
    let ac: &dyn Acompanhar = if janela {
        let instalada = ler_texto(HKCU, &destino.chave, "DisplayVersion").filter(|_| destino.exe().exists());
        let (t, s) = titulo_da_janela(instalada.as_deref());
        crate::instalando::abrir(&t, &s);
        &na_janela
    } else { &() };
    match instalar_com(&destino, &atual, PACOTE, &mut log, ac) {
        Ok(avisos) => {
            log.anotar("instalado");
            for a in &avisos { log.anotar(&format!("aviso: {a}")); crate::instalando::escolher(a, crate::instalando::Botoes::Ok); }
            if let Some(v) = versao_para_todos() {
                log.anotar(&format!("aviso: há também a {v} instalada para todos os usuários"));
                if let Some(a) = aviso_para_todos(Some(v)) { crate::instalando::escolher(&a, crate::instalando::Botoes::Ok); }
            }
            if reabrir {
                let ok = abrir_instalado(&destino.exe(), &["--depois-de-atualizar"]);
                log.anotar(&format!("programa aberto de novo: {ok}"));
            } else {
                crate::instalando::fechar();
            }
            Some(0)
        }
        Err(e) if foi_cancelado(&e) => {
            log.anotar("cancelado pela pessoa; nada foi mudado");
            // o Sobre já tinha fechado a lousa (reabrir): ela volta, na versão de antes
            reabrir_a_que_ficou(&destino, reabrir || na_janela.fechou.get());
            Some(1)
        }
        Err(e) => {
            log.anotar(&format!("ERRO: {e}"));
            if janela {
                let tem_antiga = destino.exe().exists();
                let botoes = if tem_antiga { crate::instalando::Botoes::AbrirFechar } else { crate::instalando::Botoes::Fechar };
                let msg = format!("Não deu para instalar a versão nova.{}\n\n{e}",
                    if tem_antiga { " A versão que já estava continua instalada." } else { "" });
                if crate::instalando::escolher(&msg, botoes) == crate::instalando::Escolha::Abrir {
                    abrir_instalado(&destino.exe(), &[]);
                } else {
                    crate::instalando::fechar();
                }
            }
            Some(1)
        }
    }
}

pub enum Seguir { Abrir(PathBuf), Sair }

/// Este exe foi aberto sozinho (sem o programa ao lado): é o instalador. Pergunta e instala, ou abre a cópia já
/// instalada (mesma versão ou mais nova). Depois do OK, a janela de progresso fica na tela até a lousa abrir (F8).
pub fn ao_abrir() -> Seguir {
    let Ok(atual) = std::env::current_exe() else { return Seguir::Sair };
    let Some(destino) = Destino::da_conta() else { return Seguir::Sair };
    limpar_sobras(&lugares_de_sobra(&destino));
    let completa = destino.programa.join("python").join("pythonw.exe").exists();
    let instalada = ler_texto(HKCU, &destino.chave, "DisplayVersion").filter(|_| destino.exe().exists());
    if !tem_pacote() && !pasta_para_instalar() {
        avisar("Este GizLivre.exe é de desenvolvimento e não traz o programa dentro.");
        return Seguir::Sair;
    }
    let pergunta = match instalada.as_deref() {
        Some(v) if !mais_nova(VERSAO, v) && completa => return Seguir::Abrir(destino.exe()),
        Some(v) => format!("Atualizar o Giz Livre da versão {v} para a {VERSAO}?\n\nOs quadros e os ajustes continuam \
            guardados. Se o Giz Livre estiver aberto, ele fecha e abre de novo já atualizado."),
        None => format!("Instalar o Giz Livre {VERSAO} neste computador?\n\nInstala só para a sua conta (não pede \
            administrador), cria os atalhos no menu Iniciar e na Área de Trabalho e abre a lousa."),
    };
    if perguntar(&pergunta, 0x1 | 0x20) != 1 { return Seguir::Sair; }   // OK/Cancelar, pergunta
    let (t, s) = titulo_da_janela(instalada.as_deref());
    crate::instalando::abrir(&t, &s);
    let na_janela = NaJanela::default();
    let mut log = Registro(None);
    match instalar_com(&destino, &atual, PACOTE, &mut log, &na_janela) {
        Ok(avisos) => {
            for a in &avisos { crate::instalando::escolher(a, crate::instalando::Botoes::Ok); }
            if let Some(aviso) = aviso_para_todos(versao_para_todos()) { crate::instalando::escolher(&aviso, crate::instalando::Botoes::Ok); }
            Seguir::Abrir(destino.exe())
        }
        Err(e) if foi_cancelado(&e) => {
            reabrir_a_que_ficou(&destino, na_janela.fechou.get());
            Seguir::Sair
        }
        Err(e) => {
            let tem_antiga = instalada.is_some() && destino.exe().exists();
            let botoes = if tem_antiga { crate::instalando::Botoes::AbrirFechar } else { crate::instalando::Botoes::Fechar };
            let msg = format!("Não deu para instalar o Giz Livre.{}\n\n{e}",
                if tem_antiga { " A versão que já estava continua instalada." } else { "" });
            if crate::instalando::escolher(&msg, botoes) == crate::instalando::Escolha::Abrir {
                return Seguir::Abrir(destino.exe());
            }
            crate::instalando::fechar();
            Seguir::Sair
        }
    }
}

/// "1.16.1" é mais nova que "1.16.0". Versão que não se entende conta como antiga (vale atualizar por cima).
pub fn mais_nova(esta: &str, outra: &str) -> bool {
    let partes = |v: &str| -> Option<Vec<u32>> { v.trim().split('.').map(|p| p.parse().ok()).collect() };
    match (partes(esta), partes(outra)) {
        (Some(a), Some(b)) => a > b,
        (Some(_), None) => true,
        _ => false,
    }
}

fn mesmo_arquivo(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x.to_string_lossy().eq_ignore_ascii_case(&y.to_string_lossy()),
        _ => false,
    }
}

fn apagar(p: &Path) -> io::Result<()> {
    if p.is_dir() { fs::remove_dir_all(p) } else if p.exists() { fs::remove_file(p) } else { Ok(()) }
}

/// Abre o zip do pacote dentro de `pasta`.
#[cfg(test)]
pub fn extrair(pacote: &[u8], pasta: &Path) -> io::Result<u64> {
    let mut feito = 0;
    extrair_com(pacote, pasta, &mut feito, tamanho_do_pacote(pacote)?, &())
}

/// Quantos bytes o pacote tem quando aberto (o total da barra de progresso).
fn tamanho_do_pacote(pacote: &[u8]) -> io::Result<u64> {
    let mut z = zip::ZipArchive::new(io::Cursor::new(pacote)).map_err(io::Error::other)?;
    let mut total = 0;
    for i in 0..z.len() { total += z.by_index(i).map_err(io::Error::other)?.size(); }
    Ok(total)
}

fn extrair_com(pacote: &[u8], pasta: &Path, feito: &mut u64, total: u64, ac: &dyn Acompanhar) -> io::Result<u64> {
    let mut z = zip::ZipArchive::new(io::Cursor::new(pacote)).map_err(io::Error::other)?;
    let mut soma = 0;
    for i in 0..z.len() {
        let mut f = z.by_index(i).map_err(io::Error::other)?;
        // enclosed_name recusa caminhos que saem da pasta (../, absolutos)
        let Some(rel) = f.enclosed_name() else { return Err(io::Error::other("pacote com caminho inválido")) };
        let alvo = pasta.join(rel);
        if f.is_dir() {
            fs::create_dir_all(&alvo)?;
            continue;
        }
        if let Some(p) = alvo.parent() { fs::create_dir_all(p)?; }
        soma += copiar_arquivo(&mut f, &alvo, feito, total, ac)?;
    }
    Ok(soma)
}

// A instalação é uma troca única: o pacote novo inteiro (Python, servidor, textos e o exe) é montado e conferido numa
// pasta de preparo; só então a versão aberta fecha, e cada item do pacote anterior, o exe junto, vai para uma reserva
// antes de o novo entrar. Um diário em disco diz a fase da troca: se ela parar no meio (queda de energia, processo
// morto), a próxima instalação desfaz tudo e devolve inteira a versão anterior, ou, se a troca já tinha sido conferida,
// só termina a limpeza. Nunca fica meio a meio, e a reserva só sai quando nada mais depende dela (auditorias de
// 30/10/2026, GL-N01 e o resíduo da rc.2).
const PREPARO: &str = ".instalacao-nova";
const RESERVA: &str = ".instalacao-anterior";
const DESCARTE: &str = ".instalacao-descartada";
const DIARIO: &str = ".instalacao-diario";
const FASE_TROCANDO: &str = "trocando";
const FASE_CONCLUIDA: &str = "concluida";

fn itens_da_troca() -> impl Iterator<Item = &'static str> { DO_PACOTE.iter().copied().chain([EXE]) }

/// O diário: a fase na primeira linha e, nas seguintes, os itens que a troca introduziu (não existiam antes; o desfazer
/// os tira, para não sobrar, por exemplo, um LICENSE novo ao lado da versão anterior).
fn gravar_fase(programa: &Path, fase: &str, introduzidos: &[&str]) -> io::Result<()> {
    let mut f = fs::File::create(programa.join(DIARIO))?;
    f.write_all([fase].iter().chain(introduzidos).copied().collect::<Vec<_>>().join("\n").as_bytes())?;
    f.sync_all()
}

fn ler_diario(programa: &Path) -> Option<(String, Vec<String>)> {
    let texto = fs::read_to_string(programa.join(DIARIO)).ok()?;
    let mut linhas = texto.lines().map(str::to_string);
    let fase = linhas.next().unwrap_or_default();
    Some((fase, linhas.filter(|l| itens_da_troca().any(|i| i == l)).collect()))
}

// os testes simulam falhas e quedas em cada movimento da troca
#[cfg(test)]
thread_local! {
    // movimentos contados desde o início do teste; o bit n da máscara faz o movimento n falhar
    static MOVIMENTOS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    static FALHAS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static QUEDA: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    // a reserva "presa" na limpeza (arquivo aberto por outro programa, que nem a pasta temporária aceita)
    static RESERVA_PRESA: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    // pasta temporária trocada só nesta thread: mudar o TMP valia para o processo inteiro, e os testes que rodavam ao
    // mesmo tempo criavam as pastas deles num lugar que o outro teste apagava (o vermelho do Actions na 1.16.0)
    static TEMPORARIA: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}
/// A pasta temporária do sistema (onde vai o que ficou preso na troca).
fn pasta_temporaria() -> PathBuf {
    #[cfg(test)]
    if let Some(p) = TEMPORARIA.with(|t| t.borrow().clone()) { return p; }
    std::env::temp_dir()
}
fn mover(de: &Path, para: &Path) -> io::Result<()> {
    #[cfg(test)]
    {
        let n = MOVIMENTOS.with(|m| { let n = m.get(); m.set(n + 1); n });
        if n < 64 && FALHAS.with(|f| f.get() >> n & 1 == 1) { return Err(io::Error::other("falha simulada")); }
    }
    // acesso negado (5) ou arquivo em uso (32) costuma ser antivírus ou indexador olhando um arquivo recém-copiado:
    // tenta de novo por alguns segundos antes de dar a troca por falha (e desfazê-la)
    let inicio = Instant::now();
    loop {
        match fs::rename(de, para) {
            Err(e) if matches!(e.raw_os_error(), Some(5) | Some(32)) && inicio.elapsed() < Duration::from_secs(5) => {
                std::thread::sleep(Duration::from_millis(200));
            }
            r => return r,
        }
    }
}
#[cfg(test)]
fn queda_simulada() -> bool { QUEDA.with(|q| q.get()) }
#[cfg(not(test))]
fn queda_simulada() -> bool { false }

/// Desfaz a troca: o que é novo vai para o descarte e tudo o que está na reserva volta ao lugar. Se algum movimento
/// falhar, para e devolve o erro sem apagar nada (a próxima tentativa continua de onde parou).
fn desfazer(programa: &Path, introduzidos: &[String]) -> io::Result<()> {
    let (reserva, descarte) = (programa.join(RESERVA), programa.join(DESCARTE));
    for nome in introduzidos {
        let lugar = programa.join(nome);
        if lugar.exists() && !reserva.join(nome).exists() {
            fs::create_dir_all(&descarte)?;
            let fora = descarte.join(nome);
            apagar(&fora)?;
            mover(&lugar, &fora)?;
        }
    }
    for nome in itens_da_troca() {
        let guardado = reserva.join(nome);
        if !guardado.exists() { continue; }
        let lugar = programa.join(nome);
        if lugar.exists() {
            fs::create_dir_all(&descarte)?;
            let fora = descarte.join(nome);
            apagar(&fora)?;
            mover(&lugar, &fora)?;
        }
        mover(&guardado, &lugar)?;
    }
    apagar(&reserva)?;
    let _ = apagar(&descarte);
    Ok(())
}

/// Sai o que a troca deixou para trás; o que estiver preso vai para a pasta temporária e sai depois. Devolve se tudo
/// saiu mesmo: enquanto não, o diário fica (fase "concluida") e a próxima vez só tenta limpar de novo. Antes, o diário
/// saía com a reserva pela metade, e a retomada seguinte a tomava por troca parada e misturava as versões (auditoria
/// da rc.3, 30/10/2026).
fn limpar(programa: &Path, nomes: &[&str]) -> bool {
    let lugares = [pasta_temporaria(), programa.parent().map(Path::to_path_buf).unwrap_or_default()];
    for nome in nomes {
        #[cfg(test)]
        if *nome == RESERVA && RESERVA_PRESA.with(|p| p.get()) { continue; }
        let p = programa.join(nome);
        if p.exists() && apagar(&p).is_err() { let _ = mover_para_sobra(&p, nome, &lugares); }
    }
    nomes.iter().all(|n| !programa.join(n).exists())
}

/// Antes de qualquer coisa, uma troca que parou no meio é resolvida: desfeita (fase "trocando", ou uma reserva sem
/// diário, deixada por versões anteriores) ou concluída (fase "concluida"). Também volta o GizLivre.exe.antigo das
/// versões que trocavam o exe à parte, se o exe tiver sumido.
fn recuperar_troca_parada(programa: &Path) -> io::Result<()> {
    let antigo = programa.join(format!("{EXE}.antigo"));
    if antigo.exists() && !programa.join(EXE).exists() { fs::rename(&antigo, programa.join(EXE))?; }
    match ler_diario(programa) {
        Some((fase, _)) if fase == FASE_CONCLUIDA => {
            if !limpar(programa, &[RESERVA, PREPARO, DESCARTE]) { return Ok(()); }   // o diário fica: limpa depois
        }
        Some((_, introduzidos)) => desfazer(programa, &introduzidos)?,
        None if programa.join(RESERVA).exists() => desfazer(programa, &[])?,
        None => return Ok(()),
    }
    let _ = fs::remove_file(programa.join(DIARIO));
    Ok(())
}

/// Monta o pacote novo em `preparo` (e o exe, se `exe` vier) e confere que ele tem o essencial para abrir. O
/// andamento vai para `ac`, byte a byte, sobre o total de tudo o que é copiado.
fn preparar(preparo: &Path, origem: &Path, pacote: &[u8], exe: Option<&Path>, log: &mut Registro, ac: &dyn Acompanhar)
    -> io::Result<()> {
    apagar(preparo)?;
    fs::create_dir_all(preparo)?;
    let de = origem.parent().ok_or_else(|| io::Error::other("sem a pasta do instalador"))?;
    let do_exe = if exe.is_some() { fs::metadata(origem).map(|m| m.len()).unwrap_or(0) } else { 0 };
    let mut feito = 0;
    // dentro do exe (zip) ou, na pasta de instalação, ao lado dele
    if pacote.len() > 100 {
        let total = tamanho_do_pacote(pacote)? + do_exe;
        let n = extrair_com(pacote, preparo, &mut feito, total, ac)?;
        log.anotar(&format!("pacote extraído: {n} bytes"));
        if let Some(e) = exe { copiar_arquivo(&mut fs::File::open(origem)?, e, &mut feito, total, ac)?; }
    } else {
        let itens: Vec<_> = DO_PACOTE.iter().filter(|n| de.join(n).exists()).collect();
        let total = itens.iter().map(|n| { let p = de.join(n); if p.is_dir() { tamanho_da_pasta(&p) } else {
            fs::metadata(&p).map(|m| m.len()).unwrap_or(0) } }).sum::<u64>() + do_exe;
        let mut n = 0;
        for nome in itens { n += copiar_arvore(&de.join(nome), &preparo.join(nome), &mut feito, total, ac)?; }
        log.anotar(&format!("pasta copiada: {n} bytes"));
        if let Some(e) = exe { copiar_arquivo(&mut fs::File::open(origem)?, e, &mut feito, total, ac)?; }
    }
    if !preparo.join("python").join("pythonw.exe").is_file() || !preparo.join("servidor").join("server.py").is_file() {
        return Err(io::Error::other("o pacote do Giz Livre está incompleto (falta a pasta python ou servidor): extraia \
            o zip inteiro e tente de novo"));
    }
    Ok(())
}

/// A troca: cada item que veio no pacote novo (o exe também, se não for este mesmo) vai, o anterior para a reserva e
/// o novo para o lugar; conferido o essencial, a fase vira "concluida". Se algo falhar, desfaz na hora; se nem isso
/// der, o diário fica e a próxima instalação desfaz antes de tudo.
fn trocar(programa: &Path, preparo: &Path) -> io::Result<()> {
    let reserva = programa.join(RESERVA);
    apagar(&reserva)?;
    fs::create_dir_all(&reserva)?;
    let introduzidos: Vec<&str> = itens_da_troca()
        .filter(|n| preparo.join(n).exists() && !programa.join(n).exists()).collect();
    gravar_fase(programa, FASE_TROCANDO, &introduzidos)?;
    let r = (|| -> io::Result<()> {
        for nome in itens_da_troca() {
            if !preparo.join(nome).exists() { continue; }
            if programa.join(nome).exists() { mover(&programa.join(nome), &reserva.join(nome))?; }
            mover(&preparo.join(nome), &programa.join(nome))?;
        }
        if !programa.join("python").join("pythonw.exe").is_file() || !programa.join("servidor").join("server.py").is_file()
            || !programa.join(EXE).is_file() {
            return Err(io::Error::other("a troca não ficou completa"));
        }
        gravar_fase(programa, FASE_CONCLUIDA, &introduzidos)
    })();
    if let Err(e) = r {
        if queda_simulada() { return Err(e); }   // teste: o processo "morreu" aqui, sem desfazer
        let introduzidos: Vec<String> = introduzidos.iter().map(|s| s.to_string()).collect();
        if let Err(e2) = desfazer(programa, &introduzidos) {
            return Err(io::Error::other(format!("{e}; a versão anterior volta na próxima tentativa ({e2})")));
        }
        let _ = fs::remove_file(programa.join(DIARIO));
        return Err(e);
    }
    Ok(())
}

/// Instala sem ninguém acompanhando (só os testes). Devolve os avisos do fim (D6).
#[cfg(test)]
pub fn instalar(destino: &Destino, origem: &Path, pacote: &[u8], log: &mut Registro) -> io::Result<Vec<String>> {
    instalar_com(destino, origem, pacote, log, &())
}

pub fn instalar_com(destino: &Destino, origem: &Path, pacote: &[u8], log: &mut Registro, ac: &dyn Acompanhar)
    -> io::Result<Vec<String>> {
    let atualizacao = ler_texto(HKCU, &destino.chave, "DisplayVersion").is_some();
    fs::create_dir_all(&destino.programa)?;
    recuperar_troca_parada(&destino.programa)?;
    // 1) o pacote novo inteiro, preparado e conferido antes de mexer na instalação (pode cancelar: nada mudou ainda)
    ac.etapa(Etapa::Copiando);
    let preparo = destino.programa.join(PREPARO);
    let exe = destino.exe();
    let exe_novo = preparo.join(EXE);
    let r = preparar(&preparo, origem, pacote, (!mesmo_arquivo(origem, &exe)).then_some(exe_novo.as_path()), log, ac);
    if let Err(e) = r {
        let _ = apagar(&preparo);
        return Err(e);
    }
    // 2) a versão aberta (janela própria, ou o GizLivre.exe do PyInstaller com o Edge) sai antes da troca; se uma
    //    janela da lousa ficar aberta, nada é mexido (pode cancelar enquanto espera)
    ac.etapa(Etapa::Fechando);
    match fechar_programa(&destino.programa, origem, ac) {
        Ok(n) => log.anotar(&format!("programas fechados: {n}")),
        Err(e) => { let _ = apagar(&preparo); return Err(e); }
    }
    // a última chance de cancelar: daqui em diante são segundos e não se para
    if ac.cancelado() { let _ = apagar(&preparo); return Err(erro_cancelado()); }
    // 3) a troca única, com o diário (ver trocar)
    ac.etapa(Etapa::Trocando);
    trocar(&destino.programa, &preparo).inspect_err(|_| { let _ = apagar(&preparo); })?;
    // 4) concluída: a reserva, o preparo e os restos do Inno Setup e do PyInstaller saem; o diário só depois de a reserva
    //    sair de fato (senão fica "concluida" e a próxima vez só termina a limpeza)
    let limpo = limpar(&destino.programa, &[RESERVA, PREPARO, DESCARTE]);
    limpar(&destino.programa, &RESTOS);
    if limpo { let _ = fs::remove_file(destino.programa.join(DIARIO)); } else { log.anotar("reserva presa; sai na próxima vez"); }
    // 5) atalhos: o do menu Iniciar sempre; o da Área de Trabalho na instalação nova, ou na atualização se já existia.
    //    O "Giz Livre - pasta dos quadros" do Inno fica como está. A versão nova já está no lugar: o que falhar daqui em
    //    diante vira aviso (D6), não desfaz a instalação.
    ac.etapa(Etapa::Atalhos);
    let mut avisos = vec![];
    let _ = fs::remove_file(destino.menu.join(ATALHO_DESINSTALAR));
    let area = destino.area.join(ATALHO);
    let com_area = !atualizacao || area.exists();
    {
        let _com = Com::iniciar();
        if let Err(e) = criar_atalho(&destino.menu.join(ATALHO), &exe, &destino.programa) {
            log.anotar(&format!("aviso: {e}"));
            avisos.push(AVISO_MENU.to_string());
        }
        if com_area {
            if let Err(e) = criar_atalho(&area, &exe, &destino.programa) {
                log.anotar(&format!("aviso: {e}"));
                avisos.push(AVISO_AREA.to_string());
            }
        }
    }
    if let Err(e) = registrar(destino, &exe) {
        log.anotar(&format!("aviso: {e}"));
        avisos.push(AVISO_REGISTRO.to_string());
    }
    unsafe { SHChangeNotify(0x0800_0000, 0, std::ptr::null(), std::ptr::null()) };   // SHCNE_ASSOCCHANGED: refaz ícones
    Ok(avisos)
}

pub fn desinstalar(destino: &Destino, atual: &Path, silencioso: bool) -> io::Result<()> {
    if !silencioso && perguntar("Remover o Giz Livre deste computador?\n\nOs quadros ficam guardados na pasta \
        Documentos\\Giz Livre.", 0x4 | 0x20) != 6 {
        return Ok(());
    }
    // o programa sai primeiro (auditoria de 29/10/2026, rodada 2): antes, registro e atalhos saíam e, se o exe não
    // pudesse ser movido, a desinstalação ficava pela metade. Se ele não sair, nada é mexido.
    if let Err(e) = fechar_programa(&destino.programa, atual, &()) {
        if !silencioso { avisar(&e.to_string()); }
        return Err(e);
    }
    let lugares = lugares_de_sobra(destino);
    let exe = destino.exe();
    if exe.exists() {
        if mesmo_arquivo(atual, &exe) || fs::remove_file(&exe).is_err() {
            // o programa em uso não pode ser apagado, mas pode ser movido
            mover_para_sobra(&exe, EXE, &lugares)?;
        }
    }
    for p in [destino.menu.join(ATALHO), destino.menu.join(ATALHO_DESINSTALAR), destino.area.join(ATALHO)] {
        let _ = fs::remove_file(p);
    }
    apagar_chave(HKCU, &destino.chave);
    for nome in RESTOS.iter().chain(DO_PACOTE.iter()).chain([PREPARO, RESERVA, DESCARTE, DIARIO].iter()) {
        let p = destino.programa.join(nome);
        if apagar(&p).is_err() { let _ = mover_para_sobra(&p, nome, &lugares); }
    }
    for resto in [format!("{EXE}.novo"), format!("{EXE}.antigo")] {
        let p = destino.programa.join(resto);
        if p.exists() && fs::remove_file(&p).is_err() { let _ = mover_para_sobra(&p, EXE, &lugares); }
    }
    // só some se ficou vazia: nada que o usuário tenha posto lá é apagado
    let _ = fs::remove_dir(&destino.programa);
    unsafe { SHChangeNotify(0x0800_0000, 0, std::ptr::null(), std::ptr::null()) };
    if !silencioso {
        perguntar("O Giz Livre foi removido. Os quadros continuam guardados na pasta Documentos\\Giz Livre.", 0x40);
    }
    Ok(())
}

// ---- fechar a versão aberta ----
// Só processos desta conta cujo executável está na pasta do programa (GizLivre.exe e o pythonw.exe do servidor); o
// Edge e o Chrome do professor nunca são tocados. A janela própria recebe antes o pedido de fechar (como o X), para
// a página terminar de gravar; o que sobrar em 15 s é encerrado.
fn processos_na_pasta(pasta: &Path, menos: u32) -> Vec<(u32, PathBuf)> {
    let Ok(pasta) = fs::canonicalize(pasta) else { return vec![] };
    let pasta = pasta.to_string_lossy().to_lowercase();
    let mut lista = vec![];
    unsafe {
        let foto = CreateToolhelp32Snapshot(0x2, 0);   // TH32CS_SNAPPROCESS
        if foto == -1 { return lista; }
        let mut p: Processo = std::mem::zeroed();
        p.tam = std::mem::size_of::<Processo>() as u32;
        let mut ok = Process32FirstW(foto, &mut p);
        while ok != 0 {
            if p.pid != menos && p.pid != 0 {
                let h = OpenProcess(0x1000, 0, p.pid);   // PROCESS_QUERY_LIMITED_INFORMATION
                if h != 0 {
                    let mut buf = [0u16; 1024];
                    let mut tam = buf.len() as u32;
                    if QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut tam) != 0 {
                        let caminho = PathBuf::from(String::from_utf16_lossy(&buf[..tam as usize]));
                        let c = fs::canonicalize(&caminho).unwrap_or(caminho.clone()).to_string_lossy().to_lowercase();
                        if c.starts_with(&format!("{pasta}\\")) { lista.push((p.pid, caminho)); }
                    }
                    CloseHandle(h);
                }
            }
            ok = Process32NextW(foto, &mut p);
        }
        CloseHandle(foto);
    }
    lista
}

/// Quanto a atualização espera a janela da lousa fechar: um pouco mais que o prazo que a própria janela se dá com uma
/// gravação em andamento (2 min, ESPERA_GRAVANDO em main.rs). Antes eram 15 s, e a atualização podia cortar uma
/// gravação lenta ou fechar uma janela que o professor tinha mandado ficar aberta (auditoria de 30/10/2026, GL-N02).
const ESPERA_JANELA: Duration = Duration::from_secs(130);
const FICOU_ABERTO: &str = "O Giz Livre continua aberto, talvez com um quadro que não foi salvo. Salve ou feche a \
    lousa e tente de novo. Nada foi mudado.";

/// Fecha a versão aberta antes de mexer na pasta. Cada janela da lousa recebe o pedido de fechar (como o X) e decide:
/// grava e fecha; fecha sozinha se a página travou (5 s) ou se a gravação passou de 2 min; ou fica aberta, se a
/// gravação falhou e o professor escolheu não fechar. Uma janela da lousa nunca é encerrada à força: se alguma
/// continuar aberta, devolve erro e quem chamou não mexe em nada. Só o que não tem janela da lousa (o servidor, ou a
/// 1.x do PyInstaller, que mostrava a lousa no Edge) é encerrado depois do prazo.
fn fechar_programa(pasta: &Path, este: &Path, ac: &dyn Acompanhar) -> io::Result<usize> {
    let eu = std::process::id();
    let lista: Vec<_> = processos_na_pasta(pasta, eu).into_iter().filter(|(_, c)| !mesmo_arquivo(c, este)).collect();
    if lista.is_empty() { return Ok(0); }
    ac.fechando(lista.len());
    if ac.cancelado() { return Err(erro_cancelado()); }
    let janelas: usize = lista.iter().map(|(pid, _)| janelas_da_lousa(*pid, true)).sum();
    // sem janela da lousa, não há a quem pedir: não espera
    let prazo = if janelas > 0 { ESPERA_JANELA } else { Duration::from_secs(2) };
    let inicio = Instant::now();
    while inicio.elapsed() < prazo {
        if processos_na_pasta(pasta, eu).iter().all(|(_, c)| mesmo_arquivo(c, este)) { return Ok(lista.len()); }
        // F8: a pessoa pode desistir enquanto espera; nada foi mexido (quem chamou reabre o que já tiver fechado)
        if ac.cancelado() { return Err(erro_cancelado()); }
        std::thread::sleep(Duration::from_millis(200));
    }
    let restam: Vec<_> = processos_na_pasta(pasta, eu).into_iter().filter(|(_, c)| !mesmo_arquivo(c, este)).collect();
    if restam.iter().any(|(pid, _)| janelas_da_lousa(*pid, false) > 0) {
        return Err(io::Error::other(FICOU_ABERTO));
    }
    for (pid, _) in restam {
        unsafe {
            let h = OpenProcess(0x0001 | 0x00100000, 0, pid);   // PROCESS_TERMINATE | SYNCHRONIZE
            if h != 0 { TerminateProcess(h, 1); WaitForSingleObject(h, 5000); CloseHandle(h); }
        }
    }
    Ok(lista.len())
}

/// Linha de comando de um processo desta conta (NtQueryInformationProcess, classe 60), sem abrir PowerShell.
fn linha_de_comando(pid: u32) -> Option<String> {
    unsafe {
        let h = OpenProcess(0x1000, 0, pid);   // PROCESS_QUERY_LIMITED_INFORMATION
        if h == 0 { return None; }
        let mut buf = vec![0u8; 64 * 1024];
        let mut tam = 0u32;
        let r = NtQueryInformationProcess(h, 60, buf.as_mut_ptr(), buf.len() as u32, &mut tam);
        CloseHandle(h);
        if r != 0 { return None; }
        // UNICODE_STRING { Length: u16, MaximumLength: u16, (alinhamento), Buffer: *u16 } seguido do texto
        let compr = u16::from_ne_bytes([buf[0], buf[1]]) as usize / 2;
        let ptr = usize::from_ne_bytes(buf[8..16].try_into().ok()?) as *const u16;
        if ptr.is_null() || compr == 0 { return None; }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(ptr, compr)))
    }
}

/// O --user-data-dir de uma linha de comando do WebView2 (com ou sem aspas).
pub fn pasta_de_dados_do_webview(cmd: &str) -> Option<String> {
    let i = cmd.find("--user-data-dir=")? + "--user-data-dir=".len();
    let resto = &cmd[i..];
    Some(if let Some(r) = resto.strip_prefix('"') { r.split('"').next()?.to_string() }
         else { resto.split(' ').next()?.to_string() })
}

/// Depois de uma queda do Giz Livre, o processo principal do WebView2 fica órfão até o logoff, segurando o perfil, e a
/// reabertura falha (0x80070578 ou 0xc0000409; achado do Bancada e do Giz na Tela em 29/10/2026). Encerra só os
/// msedgewebview2.exe principais (sem --type) com o --user-data-dir exatamente igual ao `perfil` e o pai já morto.
/// Devolve os PIDs encerrados.
pub fn encerrar_webview_orfao(perfil: &Path) -> Vec<u32> {
    let alvo = perfil.display().to_string().trim_end_matches('\\').to_lowercase();
    let mut vivos = std::collections::HashSet::new();
    let mut candidatos = vec![];
    unsafe {
        let foto = CreateToolhelp32Snapshot(0x2, 0);
        if foto == -1 { return vec![]; }
        let mut p: Processo = std::mem::zeroed();
        p.tam = std::mem::size_of::<Processo>() as u32;
        let mut ok = Process32FirstW(foto, &mut p);
        while ok != 0 {
            vivos.insert(p.pid);
            if String::from_utf16_lossy(&p.exe).trim_end_matches('\0').eq_ignore_ascii_case("msedgewebview2.exe") {
                candidatos.push((p.pid, p.pai));
            }
            ok = Process32NextW(foto, &mut p);
        }
        CloseHandle(foto);
    }
    let mut encerrados = vec![];
    for (pid, pai) in candidatos {
        if vivos.contains(&pai) { continue; }                       // o dono ainda está vivo: não é órfão
        let Some(cmd) = linha_de_comando(pid) else { continue };
        if cmd.contains("--type=") { continue; }                    // só o processo principal
        let Some(dados) = pasta_de_dados_do_webview(&cmd) else { continue };
        if dados.trim_end_matches('\\').to_lowercase() != alvo { continue; }   // só o perfil da nossa janela
        unsafe {
            let h = OpenProcess(0x0001 | 0x00100000, 0, pid);           // PROCESS_TERMINATE | SYNCHRONIZE
            if h == 0 { continue; }
            // só conta como encerrado o que de fato saiu (TerminateProcess aceito e o processo terminado em 3 s)
            let saiu = TerminateProcess(h, 1) != 0 && WaitForSingleObject(h, 3000) == 0;   // WAIT_OBJECT_0
            CloseHandle(h);
            if saiu { encerrados.push(pid); }
        }
    }
    encerrados
}

/// Quantos processos filhos de `pid` ainda estão vivos (os do WebView2 desta janela, ao fechar).
pub fn filhos_vivos(pid: u32) -> usize {
    let mut n = 0;
    unsafe {
        let foto = CreateToolhelp32Snapshot(0x2, 0);
        if foto == -1 { return 0; }
        let mut p: Processo = std::mem::zeroed();
        p.tam = std::mem::size_of::<Processo>() as u32;
        let mut ok = Process32FirstW(foto, &mut p);
        while ok != 0 {
            if p.pai == pid && String::from_utf16_lossy(&p.exe).trim_end_matches('\0').eq_ignore_ascii_case("msedgewebview2.exe") { n += 1; }
            ok = Process32NextW(foto, &mut p);
        }
        CloseHandle(foto);
    }
    n
}

/// Janelas da lousa ("Tauri Window") do processo. Com `fechar`, manda a cada uma o WM_CLOSE, como o X da janela.
fn janelas_da_lousa(pid: u32, fechar: bool) -> usize {
    struct Busca { pid: u32, achadas: usize, fechar: bool }
    unsafe extern "system" fn cada(h: isize, p: isize) -> i32 {
        let busca = &mut *(p as *mut Busca);
        let mut dono = 0u32;
        GetWindowThreadProcessId(h, &mut dono);
        if dono == busca.pid {
            let mut c = [0u16; 64];
            let n = GetClassNameW(h, c.as_mut_ptr(), 64);
            if String::from_utf16_lossy(&c[..n.max(0) as usize]) == "Tauri Window" {
                if busca.fechar { PostMessageW(h, 0x0010, 0, 0); }
                busca.achadas += 1;
            }
        }
        1
    }
    let mut busca = Busca { pid, achadas: 0, fechar };
    unsafe { EnumWindows(cada, &mut busca as *mut Busca as isize); }
    busca.achadas
}

// cópias antigas, movidas para a pasta temporária por uma atualização ou desinstalação com elas abertas
const PREFIXO_SOBRA: &str = "GizLivre-antigo-";

fn nome_de_sobra(lugar: &Path, nome: &str) -> PathBuf {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    lugar.join(format!("{PREFIXO_SOBRA}{}-{n}-{nome}", std::process::id()))
}

/// Onde pôr o que está preso: a pasta temporária e, se ela falhar (outro volume, sem permissão), a pasta de programas
/// da conta, que fica no mesmo volume da instalação (auditoria de 29/10/2026, rodada 2).
fn lugares_de_sobra(destino: &Destino) -> Vec<PathBuf> {
    let mut l = vec![pasta_temporaria()];
    if let Some(p) = destino.programa.parent() { l.push(p.to_path_buf()); }
    l
}

/// Move `p` para um dos lugares de sobra. Arquivo em uso (erro 32) ou acesso negado (5): tenta de novo por ~10 s.
fn mover_para_sobra(p: &Path, nome: &str, lugares: &[PathBuf]) -> io::Result<()> {
    let inicio = Instant::now();
    loop {
        let mut ultimo = io::Error::other("nenhum lugar para pôr o arquivo");
        let mut preso = false;
        for lugar in lugares {
            match fs::rename(p, nome_de_sobra(lugar, nome)) {
                Ok(()) => return Ok(()),
                Err(e) => { preso |= matches!(e.raw_os_error(), Some(5) | Some(32)); ultimo = e; }
            }
        }
        if !preso || inicio.elapsed() > Duration::from_secs(10) { return Err(ultimo); }
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn limpar_sobras(lugares: &[PathBuf]) {
    for lugar in lugares {
        let Ok(lista) = fs::read_dir(lugar) else { continue };
        for item in lista.flatten() {
            if item.file_name().to_string_lossy().starts_with(PREFIXO_SOBRA) {
                let _ = apagar(&item.path());      // o que ainda estiver aberto fica para a próxima
            }
        }
    }
}

fn tamanho_da_pasta(p: &Path) -> u64 {
    fs::read_dir(p).map(|l| l.flatten().map(|e| {
        let c = e.path();
        if c.is_dir() { tamanho_da_pasta(&c) } else { e.metadata().map(|m| m.len()).unwrap_or(0) }
    }).sum()).unwrap_or(0)
}

fn registrar(destino: &Destino, exe: &Path) -> io::Result<()> {
    apagar_chave(HKCU, &destino.chave);     // tira os valores do Inno Setup
    let exe_txt = exe.display().to_string();
    let textos = [
        ("DisplayName", format!("Giz Livre {VERSAO}")),
        ("DisplayVersion", VERSAO.to_string()),
        ("Publisher", "Heraldo Antunes (projeto livre)".to_string()),
        ("DisplayIcon", format!("{exe_txt},0")),
        ("InstallLocation", format!("{}\\", destino.programa.display())),
        ("UninstallString", format!("\"{exe_txt}\" --desinstalar")),
        ("QuietUninstallString", format!("\"{exe_txt}\" --desinstalar --silencioso")),
        ("URLInfoAbout", "https://github.com/HeraldoAntunes/giz-livre".to_string()),
    ];
    let numeros = [("NoModify", 1u32), ("NoRepair", 1), ("EstimatedSize", (tamanho_da_pasta(&destino.programa) / 1024) as u32)];
    let mut chave: isize = 0;
    let r = unsafe { RegCreateKeyExW(HKCU, largo(&destino.chave).as_ptr(), 0, std::ptr::null(), 0, 0x20006,
        std::ptr::null(), &mut chave, std::ptr::null_mut()) };
    if r != 0 { return Err(io::Error::from_raw_os_error(r)); }
    let mut erro = 0;
    for (nome, valor) in textos {
        let v = largo(&valor);
        erro |= unsafe { RegSetValueExW(chave, largo(nome).as_ptr(), 0, 1, v.as_ptr() as *const u8, (v.len() * 2) as u32) };
    }
    for (nome, valor) in numeros {
        erro |= unsafe { RegSetValueExW(chave, largo(nome).as_ptr(), 0, 4, &valor as *const u32 as *const u8, 4) };
    }
    unsafe { RegCloseKey(chave) };
    if erro != 0 { return Err(io::Error::other("não foi possível registrar em Aplicativos instalados")); }
    Ok(())
}

// ---- instalação antiga "para todos os usuários" ----
// O instalador do Inno deixava escolher instalar para todos (Arquivos de Programas, pede administrador). A instalação
// própria é só da conta e não pede administrador, então não consegue tirar aquela: avisa, para não ficarem duas
// versões com atalhos diferentes (auditoria de 29/10/2026). Tirar a antiga: Aplicativos instalados, como administrador.
pub fn versao_para_todos() -> Option<String> {
    const HKLM: isize = 0x80000002u32 as i32 as isize;
    let sub = CHAVE.strip_prefix(r"Software\").unwrap_or(CHAVE);
    ler_texto(HKLM, &format!(r"SOFTWARE\{sub}"), "DisplayVersion")
}

pub fn aviso_para_todos(versao: Option<String>) -> Option<String> {
    versao.map(|v| format!("Este computador também tem o Giz Livre {v} instalado para todos os usuários (na pasta \
        Arquivos de Programas). Ele continua lá, e o atalho dele abre a versão antiga.\n\nPara tirá-lo, abra \
        Aplicativos instalados do Windows com uma conta de administrador e desinstale o \"Giz Livre {v}\". Os quadros \
        não são apagados."))
}

// ---- WebView2 ----
// A janela usa o WebView2 da Microsoft (vem no Windows 11 e nos Windows 10 atualizados), que é separado do Edge do dia
// a dia: o programa não depende de navegador nenhum. Sem ele, avisa e leva à página de download da Microsoft.
pub fn tem_webview2() -> bool {
    const CHAVE_WV: &str = r"Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    const HKLM: isize = 0x80000002u32 as i32 as isize;
    let ler = |raiz: isize, sub: String, flags: u32| -> bool {
        let (sub, valor) = (largo(&sub), largo("pv"));
        let mut buf = [0u16; 64];
        let mut tam = (buf.len() * 2) as u32;
        let r = unsafe { RegGetValueW(raiz, sub.as_ptr(), valor.as_ptr(), flags, std::ptr::null_mut(), buf.as_mut_ptr(), &mut tam) };
        if r != 0 { return false; }
        let v = String::from_utf16_lossy(&buf[..(tam as usize / 2).min(buf.len()).saturating_sub(1)]);
        !v.is_empty() && v != "0.0.0.0"
    };
    ler(HKLM, format!(r"SOFTWARE\{CHAVE_WV}"), 0x2 | 0x20000) || ler(HKLM, format!(r"SOFTWARE\{CHAVE_WV}"), 0x2)
        || ler(HKCU, format!(r"Software\{CHAVE_WV}"), 0x2)
}

pub fn avisar_sem_webview2() {
    let texto = "O Giz Livre precisa do WebView2 da Microsoft, que mostra a lousa na janela do programa. Ele vem no \
        Windows 11 e nos Windows 10 atualizados, mas não foi encontrado neste computador.\n\nPara resolver: instale o \
        \"WebView2 Runtime\" do site da Microsoft (gratuito).\n\nAbrir a página de download agora?";
    if perguntar(texto, 0x4 | 0x30) == 6 {
        let url = largo("https://developer.microsoft.com/microsoft-edge/webview2/");
        unsafe { ShellExecuteW(0, largo("open").as_ptr(), url.as_ptr(), std::ptr::null(), std::ptr::null(), 1) };
    }
}

// ---- Windows ----
pub const HKCU: isize = 0x80000001u32 as i32 as isize;

pub fn largo(t: &str) -> Vec<u16> { t.encode_utf16().chain([0]).collect() }

#[link(name = "advapi32")]
extern "system" {
    fn RegCreateKeyExW(chave: isize, sub: *const u16, reservado: u32, classe: *const u16, opcoes: u32, acesso: u32,
        seguranca: *const u8, saida: *mut isize, disposicao: *mut u32) -> i32;
    fn RegSetValueExW(chave: isize, nome: *const u16, reservado: u32, tipo: u32, dados: *const u8, tam: u32) -> i32;
    fn RegDeleteTreeW(chave: isize, sub: *const u16) -> i32;
    fn RegCloseKey(chave: isize) -> i32;
    fn RegGetValueW(chave: isize, sub: *const u16, valor: *const u16, flags: u32, tipo: *mut u32, dados: *mut u16,
        tam: *mut u32) -> i32;
}
#[link(name = "shell32")]
extern "system" {
    fn SHGetKnownFolderPath(id: *const Guid, flags: u32, token: isize, saida: *mut *mut u16) -> i32;
    fn SHChangeNotify(evento: i32, flags: u32, a: *const c_void, b: *const c_void);
    fn ShellExecuteW(hwnd: isize, op: *const u16, arq: *const u16, params: *const u16, pasta: *const u16, mostrar: i32) -> isize;
}
#[link(name = "ole32")]
extern "system" {
    fn CoInitializeEx(reservado: *const c_void, modo: u32) -> i32;
    fn CoUninitialize();
    fn CoCreateInstance(clsid: *const Guid, externo: *const c_void, contexto: u32, iid: *const Guid,
        saida: *mut *mut c_void) -> i32;
    fn CoTaskMemFree(p: *const c_void);
}
#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(hwnd: isize, texto: *const u16, titulo: *const u16, tipo: u32) -> i32;
    fn EnumWindows(f: unsafe extern "system" fn(isize, isize) -> i32, p: isize) -> i32;
    fn GetWindowThreadProcessId(h: isize, pid: *mut u32) -> u32;
    fn GetClassNameW(h: isize, nome: *mut u16, tam: i32) -> i32;
    fn PostMessageW(h: isize, msg: u32, w: usize, l: isize) -> i32;
}
#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(h: isize, classe: u32, saida: *mut u8, tam: u32, devolvido: *mut u32) -> i32;
}
#[link(name = "kernel32")]
extern "system" {
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> isize;
    fn Process32FirstW(foto: isize, p: *mut Processo) -> i32;
    fn Process32NextW(foto: isize, p: *mut Processo) -> i32;
    fn OpenProcess(acesso: u32, herdar: i32, pid: u32) -> isize;
    fn QueryFullProcessImageNameW(h: isize, flags: u32, nome: *mut u16, tam: *mut u32) -> i32;
    fn TerminateProcess(h: isize, codigo: u32) -> i32;
    fn WaitForSingleObject(h: isize, ms: u32) -> u32;
    fn CloseHandle(h: isize) -> i32;
}

#[repr(C)]
struct Processo { tam: u32, uso: u32, pid: u32, heap: usize, modulo: u32, threads: u32, pai: u32, prioridade: i32,
    flags: u32, exe: [u16; 260] }

pub fn perguntar(texto: &str, tipo: u32) -> i32 {
    // testes (GIZ_SEM_CAIXAS=<arquivo>): a mensagem vai para o arquivo em vez de abrir uma caixa na tela do professor;
    // as perguntas valem como "Cancelar"/"Não" (nada é feito sem alguém responder)
    if let Some(arq) = std::env::var_os("GIZ_SEM_CAIXAS") {
        let _ = fs::OpenOptions::new().create(true).append(true).open(arq)
            .and_then(|mut f| writeln!(f, "caixa: {}", texto.replace('\n', " ")));
        return if tipo & 0xF == 0 { 1 } else { 2 };   // MB_OK: IDOK; as outras: IDCANCEL
    }
    unsafe { MessageBoxW(0, largo(texto).as_ptr(), largo("Giz Livre").as_ptr(), tipo) }
}
pub fn avisar(texto: &str) { perguntar(texto, 0x30); }

#[repr(C)]
struct Guid(u32, u16, u16, [u8; 8]);
#[repr(C)]
struct ChaveDePropriedade { fmtid: Guid, pid: u32 }
#[repr(C)]
struct Propvariant { vt: u16, r: [u16; 3], texto: *const u16, resto: usize }

const FOLDERID_PROGRAMS: Guid = Guid(0xA77F5D77, 0x2E2B, 0x44C3, [0xA6, 0xA2, 0xAB, 0xA6, 0x01, 0x05, 0x4A, 0x51]);
const FOLDERID_DESKTOP: Guid = Guid(0xB4BFCC3A, 0xDB2C, 0x424C, [0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41]);
const CLSID_SHELLLINK: Guid = Guid(0x00021401, 0, 0, [0xC0, 0, 0, 0, 0, 0, 0, 0x46]);
const IID_ISHELLLINKW: Guid = Guid(0x000214F9, 0, 0, [0xC0, 0, 0, 0, 0, 0, 0, 0x46]);
const IID_IPERSISTFILE: Guid = Guid(0x0000010B, 0, 0, [0xC0, 0, 0, 0, 0, 0, 0, 0x46]);
const IID_IPROPERTYSTORE: Guid = Guid(0x886D8EEB, 0x8CF2, 0x4446, [0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99]);
const PKEY_APPUSERMODEL: Guid = Guid(0x9F4C2855, 0x9F79, 0x4B39, [0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3]);

fn pasta_conhecida(id: &Guid) -> Option<PathBuf> {
    let mut p: *mut u16 = std::ptr::null_mut();
    if unsafe { SHGetKnownFolderPath(id, 0, 0, &mut p) } != 0 || p.is_null() { return None; }
    let texto = unsafe {
        let tam = (0..).take_while(|&i| *p.add(i) != 0).count();
        let t = String::from_utf16_lossy(std::slice::from_raw_parts(p, tam));
        CoTaskMemFree(p as *const c_void);
        t
    };
    Some(PathBuf::from(texto))
}

pub fn ler_texto(raiz: isize, sub: &str, valor: &str) -> Option<String> {
    let (sub, valor) = (largo(sub), largo(valor));
    let mut buf = [0u16; 260];
    let mut tam = (buf.len() * 2) as u32;
    let r = unsafe { RegGetValueW(raiz, sub.as_ptr(), valor.as_ptr(), 0x2, std::ptr::null_mut(), buf.as_mut_ptr(), &mut tam) };
    if r != 0 { return None; }
    Some(String::from_utf16_lossy(&buf[..(tam as usize / 2).min(buf.len()).saturating_sub(1)]))
}

fn apagar_chave(raiz: isize, sub: &str) {
    unsafe { RegDeleteTreeW(raiz, largo(sub).as_ptr()) };
}

/// COM aberto só enquanto os atalhos são criados.
struct Com(bool);
impl Com {
    fn iniciar() -> Com { Com(unsafe { CoInitializeEx(std::ptr::null(), 0x2) } >= 0) }   // apartamento único
}
impl Drop for Com {
    fn drop(&mut self) { if self.0 { unsafe { CoUninitialize() } } }
}

type Objeto = *mut *const usize;

/// Método `i` da tabela do objeto COM.
unsafe fn metodo<T: Copy>(obj: Objeto, i: usize) -> T { std::mem::transmute_copy(&*(*obj).add(i)) }

unsafe fn soltar(obj: Objeto) {
    let f: unsafe extern "system" fn(Objeto) -> u32 = metodo(obj, 2);
    f(obj);
}

/// Atalho para o programa com o AppUserModelID dele: fixado na barra de tarefas, fica o Giz Livre com o ícone dele.
fn criar_atalho(lnk: &Path, exe: &Path, pasta: &Path) -> io::Result<()> {
    let falha = |o: &str| io::Error::other(format!("não foi possível criar o atalho {} ({o})", lnk.display()));
    if let Some(p) = lnk.parent() { fs::create_dir_all(p)?; }
    unsafe {
        let mut link: *mut c_void = std::ptr::null_mut();
        if CoCreateInstance(&CLSID_SHELLLINK, std::ptr::null(), 1, &IID_ISHELLLINKW, &mut link) < 0 || link.is_null() {
            return Err(falha("ShellLink"));
        }
        let link = link as Objeto;
        type Texto = unsafe extern "system" fn(Objeto, *const u16) -> i32;
        type Icone = unsafe extern "system" fn(Objeto, *const u16, i32) -> i32;
        type Pedir = unsafe extern "system" fn(Objeto, *const Guid, *mut *mut c_void) -> i32;
        let (exe_t, pasta_t) = (largo(&exe.display().to_string()), largo(&pasta.display().to_string()));
        let desc = largo("Lousa livre e offline para aulas");
        let mut ok = metodo::<Texto>(link, 20)(link, exe_t.as_ptr()) >= 0               // SetPath
            && metodo::<Texto>(link, 9)(link, pasta_t.as_ptr()) >= 0                     // SetWorkingDirectory
            && metodo::<Texto>(link, 7)(link, desc.as_ptr()) >= 0                        // SetDescription
            && metodo::<Icone>(link, 17)(link, exe_t.as_ptr(), 0) >= 0;                  // SetIconLocation
        let pedir: Pedir = metodo(link, 0);                                              // QueryInterface
        let mut loja: *mut c_void = std::ptr::null_mut();
        if ok && pedir(link, &IID_IPROPERTYSTORE, &mut loja) >= 0 && !loja.is_null() {
            let loja = loja as Objeto;
            let id = largo(crate::APP_ID);
            let chave = ChaveDePropriedade { fmtid: PKEY_APPUSERMODEL, pid: 5 };          // PKEY_AppUserModel_ID
            let v = Propvariant { vt: 31, r: [0; 3], texto: id.as_ptr(), resto: 0 };     // VT_LPWSTR
            let definir: unsafe extern "system" fn(Objeto, *const ChaveDePropriedade, *const Propvariant) -> i32 =
                metodo(loja, 6);
            let gravar: unsafe extern "system" fn(Objeto) -> i32 = metodo(loja, 7);
            ok = definir(loja, &chave, &v) >= 0 && gravar(loja) >= 0;
            soltar(loja);
        } else {
            ok = false;
        }
        let mut arquivo: *mut c_void = std::ptr::null_mut();
        if ok && pedir(link, &IID_IPERSISTFILE, &mut arquivo) >= 0 && !arquivo.is_null() {
            let arquivo = arquivo as Objeto;
            let salvar: unsafe extern "system" fn(Objeto, *const u16, i32) -> i32 = metodo(arquivo, 6);
            ok = salvar(arquivo, largo(&lnk.display().to_string()).as_ptr(), 1) >= 0;
            soltar(arquivo);
        } else {
            ok = false;
        }
        soltar(link);
        if ok { Ok(()) } else { Err(falha("gravação")) }
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    // o que cada teste cria (pastas e chaves do registro) sai quando a thread dele termina, também quando ele falha:
    // o destrutor do thread_local roda depois do pânico (antes, só o fim de cada teste apagava, e a %TEMP% enchia)
    struct CriadoPeloTeste(std::cell::RefCell<(Vec<PathBuf>, Vec<String>)>);
    impl Drop for CriadoPeloTeste {
        fn drop(&mut self) {
            let (pastas, chaves) = &*self.0.borrow();
            for p in pastas { let _ = fs::remove_dir_all(p); }
            for c in chaves { apagar_chave(HKCU, c); }
            if !chaves.is_empty() { apagar_mae_das_chaves(); }
        }
    }
    thread_local! {
        static CRIADO: CriadoPeloTeste = CriadoPeloTeste(std::cell::RefCell::new((Vec::new(), Vec::new())));
    }
    fn apagar_ao_terminar(pasta: &Path) { CRIADO.with(|c| c.0.borrow_mut().0.push(pasta.to_path_buf())); }
    fn apagar_mae_das_chaves() {
        #[link(name = "advapi32")]
        extern "system" { fn RegDeleteKeyW(chave: isize, sub: *const u16) -> i32; }
        unsafe { RegDeleteKeyW(HKCU, largo(r"Software\GizLivreTeste").as_ptr()) };   // falha se ainda tem filhas
    }

    #[test]
    fn avisa_da_instalacao_para_todos_so_quando_existe() {
        assert!(aviso_para_todos(None).is_none());
        let a = aviso_para_todos(Some("1.15.2".into())).unwrap();
        assert!(a.contains("1.15.2") && a.contains("administrador") && a.contains("quadros"));
        // a chave procurada na parte do computador é a do Inno (HKLM\SOFTWARE\...\Uninstall\{...}_is1)
        assert!(CHAVE.starts_with(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{6F1B6C2E"));
        assert_eq!(versao_para_todos(), None);   // neste PC o Giz Livre nunca foi instalado para todos
    }

    // auditoria de 29/10/2026 (rodada 2): mover o exe em uso para a pasta temporária pode falhar (TEMP em outro volume,
    // arquivo preso); isso acontecia DEPOIS de tirar registro e atalhos, e a desinstalação ficava pela metade
    #[test]
    fn desinstalar_nao_deixa_pela_metade_se_o_exe_nao_sai() {
        let d = destino_de_teste("metade");
        fs::create_dir_all(&d.programa).unwrap();
        fs::write(d.exe(), b"programa").unwrap();
        fs::create_dir_all(&d.menu).unwrap();
        fs::write(d.menu.join(ATALHO), b"x").unwrap();
        registrar(&d, &d.exe()).unwrap();
        // a temporária num lugar onde nada pode ser posto (simula outro volume sem permissão): o exe não sai
        let antes = TEMPORARIA.with(|t| t.replace(Some(d.programa.join("nao-existe").join("de-jeito-nenhum"))));
        let r = desinstalar(&d, &d.exe(), true);
        TEMPORARIA.with(|t| *t.borrow_mut() = antes);
        if r.is_err() {
            // não deu para tirar o programa: então nada pode ter sido mexido
            assert!(ler_texto(HKCU, &d.chave, "DisplayVersion").is_some(), "o registro saiu e o programa ficou");
            assert!(d.menu.join(ATALHO).exists(), "o atalho saiu e o programa ficou");
        } else {
            assert!(!d.exe().exists() && ler_texto(HKCU, &d.chave, "DisplayVersion").is_none());
        }
        apagar_chave(HKCU, &d.chave);
        let _ = fs::remove_dir_all(d.programa.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn le_a_pasta_de_dados_do_webview_com_e_sem_aspas() {
        let c = r#""C:\Program Files (x86)\Microsoft\EdgeWebView\Application\1\msedgewebview2.exe" --embedded-browser-webview=1 --user-data-dir="C:\Users\x\AppData\Local\Giz Livre\janela\EBWebView" --noerrdialogs"#;
        assert_eq!(pasta_de_dados_do_webview(c).as_deref(), Some(r"C:\Users\x\AppData\Local\Giz Livre\janela\EBWebView"));
        assert_eq!(pasta_de_dados_do_webview(r"w.exe --user-data-dir=C:\p\EBWebView --x").as_deref(), Some(r"C:\p\EBWebView"));
        assert_eq!(pasta_de_dados_do_webview("w.exe --type=renderer"), None);
    }

    #[test]
    fn compara_versoes() {
        assert!(mais_nova("1.16.1", "1.16.0"));
        assert!(mais_nova("1.16.0", "1.15.2"));
        assert!(mais_nova("2.0.0", "1.99.9"));
        assert!(!mais_nova("1.16.0", "1.16.0"));
        assert!(!mais_nova("1.15.2", "1.16.0"));
        assert!(mais_nova("1.16.0", "versão estranha"));
    }

    // só a chave deste teste: apagar a "Software\GizLivreTeste" inteira levava junto as dos testes que rodavam ao
    // mesmo tempo (instala_por_cima_do_inno_e_desinstala falhava com 16 threads); a mãe sai quando ficar vazia
    fn apagar_chave_de_teste(d: &Destino) {
        apagar_chave(HKCU, &d.chave);
        apagar_mae_das_chaves();
    }

    fn destino_de_teste(nome: &str) -> Destino {
        let base = std::env::temp_dir().join(format!("gizlivre-teste-instalacao-{nome}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        apagar_ao_terminar(&base);
        // as sobras presas da troca (GizLivre-antigo-*) vão para dentro da pasta do teste, não para a %TEMP%
        let _ = fs::create_dir_all(base.join("temp"));
        TEMPORARIA.with(|t| *t.borrow_mut() = Some(base.join("temp")));
        let chave = format!(r"Software\GizLivreTeste\{nome}-{}", std::process::id());
        CRIADO.with(|c| c.0.borrow_mut().1.push(chave.clone()));
        Destino { programa: base.join("Programs").join("Giz Livre"), menu: base.join("Menu"), area: base.join("Area"), chave }
    }

    fn pacote_de_teste(conteudo: &[u8]) -> Vec<u8> {
        let mut z = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        let op = zip::write::SimpleFileOptions::default();
        z.start_file("python/pythonw.exe", op).unwrap();
        z.write_all(conteudo).unwrap();
        z.start_file("servidor/server.py", op).unwrap();
        z.write_all(b"print()").unwrap();
        z.start_file("LICENSE", op).unwrap();
        z.write_all(b"MIT").unwrap();
        z.finish().unwrap().into_inner()
    }

    #[test]
    fn extrai_o_pacote_e_recusa_caminho_para_fora() {
        let d = destino_de_teste("extrair");
        assert!(extrair(&pacote_de_teste(b"py"), &d.programa).unwrap() > 0);
        assert_eq!(fs::read(d.programa.join("python").join("pythonw.exe")).unwrap(), b"py");
        let mut z = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        z.start_file("../fora.txt", zip::write::SimpleFileOptions::default()).unwrap();
        z.write_all(b"x").unwrap();
        let ruim = z.finish().unwrap().into_inner();
        assert!(extrair(&ruim, &d.programa).is_err());
        assert!(!d.programa.parent().unwrap().join("fora.txt").exists());
        let _ = fs::remove_dir_all(d.programa.parent().unwrap().parent().unwrap());
    }

    // o que a instalação faz com as pastas, por cima de uma instalação do Inno + PyInstaller (sem o pacote embutido,
    // que só existe no build montado: aqui vai um pacote de teste)
    #[test]
    fn instala_por_cima_do_inno_e_desinstala() {
        let d = destino_de_teste("ciclo");
        let base = d.programa.parent().unwrap().parent().unwrap().to_path_buf();
        fs::create_dir_all(d.programa.join("_internal")).unwrap();
        fs::write(d.programa.join("_internal").join("python313.dll"), b"x").unwrap();
        fs::write(d.programa.join("unins000.exe"), b"x").unwrap();
        fs::create_dir_all(&d.menu).unwrap();
        fs::write(d.menu.join(ATALHO_DESINSTALAR), b"x").unwrap();
        let origem = base.join("baixado").join(EXE);
        fs::create_dir_all(origem.parent().unwrap()).unwrap();
        fs::write(&origem, b"programa novo").unwrap();
        let mut log = Registro(None);
        let pacote = pacote_de_teste(b"py");
        instalar(&d, &origem, &pacote, &mut log).unwrap();
        assert_eq!(fs::read(d.exe()).unwrap(), b"programa novo");
        assert!(!d.programa.join("_internal").exists() && !d.programa.join("unins000.exe").exists());
        assert!(d.menu.join(ATALHO).exists() && d.area.join(ATALHO).exists());
        assert!(!d.menu.join(ATALHO_DESINSTALAR).exists());
        assert_eq!(ler_texto(HKCU, &d.chave, "DisplayVersion").as_deref(), Some(VERSAO));
        assert!(ler_texto(HKCU, &d.chave, "UninstallString").unwrap().ends_with("--desinstalar"));

        // atualização: quem tirou o atalho da Área de Trabalho não o ganha de volta
        fs::remove_file(d.area.join(ATALHO)).unwrap();
        fs::write(&origem, b"programa mais novo").unwrap();
        instalar(&d, &origem, &pacote, &mut log).unwrap();
        assert_eq!(fs::read(d.exe()).unwrap(), b"programa mais novo");
        assert!(!d.area.join(ATALHO).exists());

        assert!(d.programa.join("python").join("pythonw.exe").exists());
        // um arquivo do usuário na pasta impede que ela suma, e só ele fica
        fs::write(d.programa.join("meu-quadro.lousa"), b"{}").unwrap();
        desinstalar(&d, &origem, true).unwrap();
        assert!(ler_texto(HKCU, &d.chave, "DisplayVersion").is_none());
        assert!(!d.menu.join(ATALHO).exists());
        let sobrou: Vec<_> = fs::read_dir(&d.programa).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(sobrou, vec![std::ffi::OsString::from("meu-quadro.lousa")]);
        apagar_chave_de_teste(&d);
        let _ = fs::remove_dir_all(base);
    }

    // auditoria de 30/10/2026 (GL-N01): uma instalação que falha não pode deixar o exe sem o Python e o servidor
    // anteriores. Cada caso parte de uma versão instalada e confere que ela continua inteira.
    fn instalada_antes(nome: &str) -> (Destino, PathBuf) {
        let d = destino_de_teste(nome);
        let base = d.programa.parent().unwrap().parent().unwrap().to_path_buf();
        for (rel, txt) in [("python/pythonw.exe", "py antigo"), ("servidor/server.py", "srv antigo"), ("LICENSE", "MIT")] {
            let p = d.programa.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, txt).unwrap();
        }
        fs::write(d.exe(), b"exe antigo").unwrap();
        (d, base)
    }
    fn continua_a_antiga(d: &Destino) {
        assert_eq!(fs::read_to_string(d.programa.join("python/pythonw.exe")).unwrap(), "py antigo");
        assert_eq!(fs::read_to_string(d.programa.join("servidor/server.py")).unwrap(), "srv antigo");
        assert_eq!(fs::read(d.exe()).unwrap(), b"exe antigo");
        assert!(!d.programa.join(PREPARO).exists() && !d.programa.join(RESERVA).exists());
    }
    // pasta de instalação extraída do zip (o exe sem nada dentro, com python\ e servidor\ ao lado)
    fn pasta_do_zip(base: &Path, com_python: bool) -> PathBuf {
        let de = base.join("Instalar-GizLivre");
        if com_python {
            fs::create_dir_all(de.join("python")).unwrap();
            fs::write(de.join("python/pythonw.exe"), "py novo").unwrap();
        }
        fs::create_dir_all(de.join("servidor")).unwrap();
        fs::write(de.join("servidor/server.py"), "srv novo").unwrap();
        fs::write(de.join(EXE), b"exe novo").unwrap();
        de.join(EXE)
    }
    fn trava(p: &Path) -> fs::File {   // arquivo aberto sem dividir com ninguém: não se lê, não se move
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new().read(true).share_mode(0).open(p).unwrap()
    }

    // antivírus ou indexador segurando por um instante um arquivo recém-copiado: a troca espera e tenta de novo, em vez
    // de desistir no primeiro "acesso negado" (os testes da troca falharam assim no GitHub Actions da 1.16.0)
    // a troca da pasta temporária num teste não pode valer para os que rodam ao mesmo tempo (antes, com set_var do
    // TMP, valia para o processo inteiro)
    #[test]
    fn trocar_a_temporaria_num_teste_nao_vaza_para_os_outros() {
        let real = pasta_temporaria();
        let la = std::thread::spawn(|| {
            TEMPORARIA.with(|t| *t.borrow_mut() = Some(PathBuf::from("Z:/nao-existe")));
            pasta_temporaria()
        }).join().unwrap();
        assert_eq!(la, PathBuf::from("Z:/nao-existe"));
        assert_eq!(pasta_temporaria(), real);
        assert_eq!(real, std::env::temp_dir());
    }

    #[test]
    fn mover_espera_arquivo_preso_por_um_instante() {
        simular(0, false);
        let base = std::env::temp_dir().join(format!("gizlivre-teste-preso-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        apagar_ao_terminar(&base);
        fs::create_dir_all(base.join("de")).unwrap();
        fs::write(base.join("de/pythonw.exe"), "py").unwrap();
        let preso = trava(&base.join("de/pythonw.exe"));
        let solta = std::thread::spawn(move || { std::thread::sleep(std::time::Duration::from_millis(800)); drop(preso); });
        mover(&base.join("de"), &base.join("para")).unwrap();
        solta.join().unwrap();
        assert_eq!(fs::read_to_string(base.join("para/pythonw.exe")).unwrap(), "py");
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn instalacao_com_origem_incompleta_nao_mexe_na_anterior() {
        let (d, base) = instalada_antes("incompleta");
        let origem = pasta_do_zip(&base, false);
        let erro = instalar(&d, &origem, &[], &mut Registro(None)).unwrap_err();
        assert!(erro.to_string().contains("incompleto"), "{erro}");
        continua_a_antiga(&d);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn instalacao_com_falha_de_copia_nao_mexe_na_anterior() {
        let (d, base) = instalada_antes("copia");
        let origem = pasta_do_zip(&base, true);
        let _t = trava(&origem.parent().unwrap().join("servidor/server.py"));
        assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
        continua_a_antiga(&d);
        drop(_t);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn troca_que_falha_no_meio_devolve_a_anterior() {
        let (d, base) = instalada_antes("meio");
        let origem = pasta_do_zip(&base, true);
        // o python já foi para a reserva quando o servidor não sai do lugar: o python tem de voltar
        let t = trava(&d.programa.join("servidor/server.py"));
        assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
        drop(t);
        continua_a_antiga(&d);
        // e, solto o arquivo, a mesma instalação vai até o fim
        instalar(&d, &origem, &[], &mut Registro(None)).unwrap();
        assert_eq!(fs::read_to_string(d.programa.join("python/pythonw.exe")).unwrap(), "py novo");
        assert_eq!(fs::read_to_string(d.programa.join("servidor/server.py")).unwrap(), "srv novo");
        assert_eq!(fs::read(d.exe()).unwrap(), b"exe novo");
        assert!(!d.programa.join(PREPARO).exists() && !d.programa.join(RESERVA).exists());
        apagar_chave_de_teste(&d);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn troca_parada_por_queda_e_recuperada_antes_de_tudo() {
        let (d, base) = instalada_antes("parada");
        // queda no meio de uma troca anterior: python e servidor estavam na reserva
        fs::create_dir_all(d.programa.join(RESERVA)).unwrap();
        for n in ["python", "servidor"] { fs::rename(d.programa.join(n), d.programa.join(RESERVA).join(n)).unwrap(); }
        let origem = pasta_do_zip(&base, false);   // e a nova tentativa falha logo no preparo
        assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
        continua_a_antiga(&d);
        let _ = fs::remove_dir_all(base);
    }

    fn simular(falhas: u64, queda: bool) {
        MOVIMENTOS.with(|m| m.set(0));
        FALHAS.with(|f| f.set(falhas));
        QUEDA.with(|q| q.set(queda));
        RESERVA_PRESA.with(|p| p.set(false));
    }

    // auditoria da rc.3: a reserva não sai na limpeza (presa); o diário fica "concluida", e a retomada seguinte só
    // limpa, sem desfazer a versão nova (antes, o diário saía e a retomada misturava as versões)
    #[test]
    fn reserva_presa_na_limpeza_nao_vira_troca_parada() {
        let (d, base) = instalada_antes("presa");
        let origem = pasta_do_zip(&base, true);
        simular(0, false);
        RESERVA_PRESA.with(|p| p.set(true));
        instalar(&d, &origem, &[], &mut Registro(None)).unwrap();
        RESERVA_PRESA.with(|p| p.set(false));
        assert!(d.programa.join(RESERVA).exists());
        assert_eq!(ler_diario(&d.programa).map(|(f, _)| f).as_deref(), Some(FASE_CONCLUIDA));
        recuperar_troca_parada(&d.programa).unwrap();
        continua_a_nova(&d);
        apagar_chave_de_teste(&d);
        let _ = fs::remove_dir_all(base);
    }

    // um item que a versão anterior não tinha (aqui, os ícones) sai junto quando a troca é desfeita
    #[test]
    fn desfazer_tira_o_que_a_troca_introduziu() {
        let (d, base) = instalada_antes("introduzido");
        let origem = pasta_do_zip(&base, true);
        fs::create_dir_all(origem.parent().unwrap().join("icones")).unwrap();
        fs::write(origem.parent().unwrap().join("icones/LEIA-ME.txt"), "novo").unwrap();
        // movimentos: python 0 e 1, servidor 2 e 3, ícones 4 (só entra), exe 5 e 6: falha ao pôr o exe novo
        simular(1 << 6, false);
        assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
        simular(0, false);
        continua_a_antiga(&d);
        assert!(!d.programa.join("icones").exists());
        // e com queda no mesmo ponto: a retomada também tira os ícones
        simular(1 << 6, true);
        assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
        simular(0, false);
        recuperar_troca_parada(&d.programa).unwrap();
        continua_a_antiga(&d);
        assert!(!d.programa.join("icones").exists());
        let _ = fs::remove_dir_all(base);
    }
    fn continua_a_nova(d: &Destino) {
        assert_eq!(fs::read_to_string(d.programa.join("python/pythonw.exe")).unwrap(), "py novo");
        assert_eq!(fs::read_to_string(d.programa.join("servidor/server.py")).unwrap(), "srv novo");
        assert_eq!(fs::read(d.exe()).unwrap(), b"exe novo");
        for n in [PREPARO, RESERVA, DESCARTE, DIARIO] { assert!(!d.programa.join(n).exists(), "{n} sobrou"); }
    }
    // a troca tem 6 movimentos (python, servidor e exe: reserva e lugar); uma falha em qualquer um devolve a anterior
    // inteira na hora
    #[test]
    fn falha_em_cada_movimento_devolve_a_anterior_inteira() {
        for n in 0..6 {
            let (d, base) = instalada_antes(&format!("falha{n}"));
            let origem = pasta_do_zip(&base, true);
            simular(1 << n, false);
            assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err(), "movimento {n}");
            simular(0, false);
            continua_a_antiga(&d);
            assert!(!d.programa.join(DIARIO).exists());
            let _ = fs::remove_dir_all(base);
        }
    }

    // queda de energia depois de cada movimento (nada desfeito na hora): a próxima instalação resolve antes de tudo e
    // volta a anterior inteira, nunca meio a meio, mesmo que a nova tentativa falhe logo no preparo
    #[test]
    fn queda_depois_de_cada_movimento_e_resolvida_sem_misturar_versoes() {
        for n in 0..6 {
            let (d, base) = instalada_antes(&format!("queda{n}"));
            let origem = pasta_do_zip(&base, true);
            simular(1 << n, true);
            assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
            simular(0, false);
            fs::remove_dir_all(origem.parent().unwrap().join("python")).unwrap();   // a nova tentativa vem incompleta
            assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
            continua_a_antiga(&d);
            let _ = fs::remove_dir_all(base);
        }
    }

    // a falha acontece também no próprio desfazer: nada é apagado, e a retomada seguinte termina de devolver tudo
    #[test]
    fn falha_no_desfazer_guarda_a_reserva_e_a_retomada_termina() {
        let (d, base) = instalada_antes("desfazer");
        let origem = pasta_do_zip(&base, true);
        // movimento 3 (pôr o servidor novo) falha; no desfazer, o 4 tira o python novo e o 5 (devolver o python
        // antigo) também falha
        simular(1 << 3 | 1 << 5, false);
        let erro = instalar(&d, &origem, &[], &mut Registro(None)).unwrap_err();
        assert!(erro.to_string().contains("próxima tentativa"), "{erro}");
        assert!(d.programa.join(DIARIO).exists() && d.programa.join(RESERVA).join("python").exists());
        simular(0, false);
        recuperar_troca_parada(&d.programa).unwrap();
        assert_eq!(fs::read_to_string(d.programa.join("python/pythonw.exe")).unwrap(), "py antigo");
        assert_eq!(fs::read_to_string(d.programa.join("servidor/server.py")).unwrap(), "srv antigo");
        assert_eq!(fs::read(d.exe()).unwrap(), b"exe antigo");
        assert!(!d.programa.join(RESERVA).exists() && !d.programa.join(DIARIO).exists());
        let _ = fs::remove_dir_all(base);
    }

    // troca concluída, mas a limpeza não terminou: a retomada só limpa, sem desfazer a nova
    #[test]
    fn troca_concluida_e_so_limpa() {
        let (d, base) = instalada_antes("concluida");
        let origem = pasta_do_zip(&base, true);
        simular(0, false);
        instalar(&d, &origem, &[], &mut Registro(None)).unwrap();
        fs::create_dir_all(d.programa.join(RESERVA).join("python")).unwrap();
        fs::write(d.programa.join(RESERVA).join("python/pythonw.exe"), "py antigo").unwrap();
        gravar_fase(&d.programa, FASE_CONCLUIDA, &[]).unwrap();
        recuperar_troca_parada(&d.programa).unwrap();
        continua_a_nova(&d);
        apagar_chave_de_teste(&d);
        let _ = fs::remove_dir_all(base);
    }

    // a sobra das versões que trocavam o exe à parte (GizLivre.exe.antigo sem o exe): volta antes de tudo, mesmo
    // quando a nova tentativa falha no preparo
    #[test]
    fn exe_antigo_de_troca_parada_volta_mesmo_com_preparo_falho() {
        let (d, base) = instalada_antes("exe-antigo");
        fs::rename(d.exe(), d.programa.join(format!("{EXE}.antigo"))).unwrap();
        let origem = pasta_do_zip(&base, false);
        assert!(instalar(&d, &origem, &[], &mut Registro(None)).is_err());
        continua_a_antiga(&d);
        let _ = fs::remove_dir_all(base);
    }

    // ---- F8: barra de progresso, Cancelar e avisos ----
    use std::cell::{Cell, RefCell};

    /// Grava o que a instalação conta e cancela onde mandarem.
    #[derive(Default)]
    struct Espiao {
        etapas: RefCell<Vec<Etapa>>,
        copias: RefCell<Vec<(u64, u64)>>,
        cancelar_depois_de: Cell<Option<usize>>,   // cancela depois de N avisos de cópia
        cancelar_na: Cell<Option<Etapa>>,          // cancela ao chegar nesta etapa
        cancelou: Cell<bool>,
    }
    impl Acompanhar for Espiao {
        fn etapa(&self, e: Etapa) {
            self.etapas.borrow_mut().push(e);
            if self.cancelar_na.get() == Some(e) { self.cancelou.set(true); }
        }
        fn copiado(&self, feito: u64, total: u64) {
            self.copias.borrow_mut().push((feito, total));
            if self.cancelar_depois_de.get().is_some_and(|n| self.copias.borrow().len() >= n) { self.cancelou.set(true); }
        }
        fn cancelado(&self) -> bool { self.cancelou.get() }
    }

    /// Retrato da pasta: cada arquivo (caminho e conteúdo) num hash só, como o "antes e depois" da gestão.
    fn hash_da_pasta(p: &Path) -> u64 {
        use std::hash::{Hash, Hasher};
        fn juntar(base: &Path, p: &Path, lista: &mut Vec<(String, Vec<u8>)>) {
            let mut itens: Vec<_> = fs::read_dir(p).unwrap().flatten().collect();
            itens.sort_by_key(|e| e.file_name());
            for e in itens {
                let c = e.path();
                if c.is_dir() { juntar(base, &c, lista); }
                else { lista.push((c.strip_prefix(base).unwrap().display().to_string(), fs::read(&c).unwrap())); }
            }
        }
        let mut lista = vec![];
        juntar(p, p, &mut lista);
        let mut h = std::collections::hash_map::DefaultHasher::new();
        lista.hash(&mut h);
        h.finish()
    }

    // pasta de instalação com arquivos grandes o bastante para a cópia avisar várias vezes (blocos de 1 MB)
    fn pasta_do_zip_grande(base: &Path) -> PathBuf {
        let exe = pasta_do_zip(base, true);
        let de = exe.parent().unwrap();
        fs::write(de.join("python/python313.dll"), vec![7u8; 3 << 20]).unwrap();
        fs::write(de.join("servidor/grande.bin"), vec![9u8; 2 << 20]).unwrap();
        exe
    }

    #[test]
    fn copia_conta_o_andamento_ate_o_total_e_segue_a_ordem_das_etapas() {
        let (d, base) = instalada_antes("andamento");
        let origem = pasta_do_zip_grande(&base);
        simular(0, false);
        let e = Espiao::default();
        assert!(instalar_com(&d, &origem, &[], &mut Registro(None), &e).unwrap().is_empty());
        let copias = e.copias.borrow();
        assert!(copias.len() >= 5, "a cópia deveria avisar a cada bloco: {}", copias.len());
        assert!(copias.windows(2).all(|w| w[0].0 <= w[1].0 && w[0].1 == w[1].1), "o andamento só cresce, com o mesmo total");
        let (feito, total) = *copias.last().unwrap();
        assert_eq!(feito, total, "a cópia termina em 100%");
        assert_eq!(*e.etapas.borrow(), vec![Etapa::Copiando, Etapa::Fechando, Etapa::Trocando, Etapa::Atalhos]);
        drop(copias);
        assert_eq!(fs::read(d.programa.join("python/python313.dll")).unwrap().len(), 3 << 20);
        apagar_chave_de_teste(&d);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn o_pacote_dentro_do_exe_tambem_conta_o_andamento() {
        let d = destino_de_teste("andamento-zip");
        let base = d.programa.parent().unwrap().parent().unwrap().to_path_buf();
        let origem = base.join("baixado").join(EXE);
        fs::create_dir_all(origem.parent().unwrap()).unwrap();
        fs::write(&origem, vec![1u8; 1 << 20]).unwrap();
        let pacote = pacote_de_teste(&vec![5u8; 2 << 20]);
        let e = Espiao::default();
        instalar_com(&d, &origem, &pacote, &mut Registro(None), &e).unwrap();
        let (feito, total) = *e.copias.borrow().last().unwrap();
        assert_eq!(feito, total);
        assert!(total >= 3 << 20, "o total soma o pacote e o exe: {total}");
        apagar_chave_de_teste(&d);
        let _ = fs::remove_dir_all(base);
    }

    // complemento da gestão: depois de cancelar na cópia, a instalação velha fica intacta, conferida pelo hash da
    // pasta antes e depois
    #[test]
    fn cancelar_na_copia_deixa_a_instalacao_velha_intacta() {
        let (d, base) = instalada_antes("cancelar-copia");
        let origem = pasta_do_zip_grande(&base);
        simular(0, false);
        let antes = hash_da_pasta(&d.programa);
        let e = Espiao::default();
        e.cancelar_depois_de.set(Some(2));
        let erro = instalar_com(&d, &origem, &[], &mut Registro(None), &e).unwrap_err();
        assert!(foi_cancelado(&erro), "{erro}");
        assert_eq!(*e.etapas.borrow(), vec![Etapa::Copiando], "parou na cópia, sem fechar nem trocar nada");
        assert!(!d.programa.join(PREPARO).exists(), "o preparo saiu");
        assert_eq!(hash_da_pasta(&d.programa), antes, "a pasta da instalação velha mudou");
        continua_a_antiga(&d);
        let _ = fs::remove_dir_all(base);
    }

    // a troca não se cancela: um pedido de cancelar que chega nela (ou depois) é ignorado e a versão nova entra inteira
    #[test]
    fn cancelar_na_troca_nao_vale_e_a_nova_entra_inteira() {
        for etapa in [Etapa::Trocando, Etapa::Atalhos] {
            let (d, base) = instalada_antes(&format!("cancelar-{etapa:?}"));
            let origem = pasta_do_zip(&base, true);
            simular(0, false);
            let e = Espiao::default();
            e.cancelar_na.set(Some(etapa));
            assert!(instalar_com(&d, &origem, &[], &mut Registro(None), &e).is_ok(), "{etapa:?}");
            continua_a_nova(&d);
            apagar_chave_de_teste(&d);
            let _ = fs::remove_dir_all(base);
        }
    }

    // cancelar enquanto espera o Giz aberto fechar: para de esperar, nada é encerrado e nada muda na pasta
    #[test]
    fn cancelar_na_espera_do_giz_aberto_nao_mexe_em_nada() {
        let (d, base) = instalada_antes("cancelar-espera");
        // um programa rodando de dentro da pasta da instalação (uma cópia do ping, que fica 30 s vivo)
        let ping = d.programa.join("ping.exe");
        fs::copy(r"C:\Windows\System32\PING.EXE", &ping).unwrap();
        let mut vivo = std::process::Command::new(&ping).args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null()).spawn().unwrap();
        let origem = pasta_do_zip(&base, true);
        simular(0, false);
        let antes = hash_da_pasta(&d.programa);
        let e = Espiao::default();
        e.cancelar_na.set(Some(Etapa::Fechando));
        let erro = instalar_com(&d, &origem, &[], &mut Registro(None), &e).unwrap_err();
        let ainda_vivo = vivo.try_wait().unwrap().is_none();
        let _ = vivo.kill();
        let _ = vivo.wait();
        assert!(foi_cancelado(&erro), "{erro}");
        assert!(ainda_vivo, "cancelar não pode encerrar o programa aberto");
        assert_eq!(hash_da_pasta(&d.programa), antes);
        continua_a_antiga(&d);
        let _ = fs::remove_dir_all(base);
    }

    // D6: atalho ou registro que falham depois da troca viram aviso (com o que faltou e como resolver); a versão nova fica
    #[test]
    fn falha_no_atalho_ou_no_registro_vira_aviso_e_a_nova_fica() {
        let (d, base) = instalada_antes("aviso-atalho");
        let origem = pasta_do_zip(&base, true);
        simular(0, false);
        // a "pasta" do menu Iniciar é um arquivo: o atalho não tem onde ficar
        fs::write(&d.menu, b"nao e pasta").unwrap();
        let avisos = instalar_com(&d, &origem, &[], &mut Registro(None), &()).unwrap();
        assert!(avisos.iter().any(|a| a.contains("menu Iniciar") && a.contains("rode de novo")), "{avisos:?}");
        continua_a_nova(&d);
        assert_eq!(ler_texto(HKCU, &d.chave, "DisplayVersion").as_deref(), Some(VERSAO));
        apagar_chave_de_teste(&d);
        let _ = fs::remove_dir_all(base);

        let (mut d, base) = instalada_antes("aviso-registro");
        let origem = pasta_do_zip(&base, true);
        // nome de chave com mais de 255 letras: o Windows recusa criar
        d.chave = format!(r"Software\GizLivreTeste\{}", "x".repeat(300));
        let avisos = instalar_com(&d, &origem, &[], &mut Registro(None), &()).unwrap();
        assert_eq!(avisos, vec![AVISO_REGISTRO.to_string()]);
        assert!(AVISO_REGISTRO.contains("Aplicativos instalados") && AVISO_REGISTRO.contains("rode de novo"));
        continua_a_nova(&d);
        let _ = fs::remove_dir_all(base);
    }

    // D2: o /SILENT (o Sobre) mostra a janela; o /VERYSILENT e o --instalar não
    #[test]
    fn so_o_silent_do_sobre_mostra_a_janela() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(mostra_janela_de_progresso(&a(&["/SILENT", "/CURRENTUSER", "/NORESTART", "/SUPPRESSMSGBOXES",
            "/FORCECLOSEAPPLICATIONS", "/reabrir=1", "/LOG=x"])));
        assert!(mostra_janela_de_progresso(&a(&["/silent"])));
        assert!(!mostra_janela_de_progresso(&a(&["/VERYSILENT"])));
        assert!(!mostra_janela_de_progresso(&a(&["/SILENT", "/VERYSILENT"])));
        assert!(!mostra_janela_de_progresso(&a(&["--instalar"])));
        assert!(!mostra_janela_de_progresso(&a(&["--instalar", "/LOG=x"])));
        assert!(!mostra_janela_de_progresso(&a(&["/S"])));
        assert!(!mostra_janela_de_progresso(&a(&[])));
    }

    // complemento da gestão ao D2: o winget instala sem janela. Lê os manifestos de verdade (installer/winget) e
    // confere que as opções de cada um (Silent e SilentWithProgress) não abrem a janela de progresso
    #[test]
    fn o_winget_nao_ganha_janela() {
        fn achar(p: &Path, saida: &mut Vec<PathBuf>) {
            for e in fs::read_dir(p).unwrap().flatten() {
                let c = e.path();
                if c.is_dir() { achar(&c, saida); }
                else if c.file_name().unwrap().to_string_lossy().ends_with(".installer.yaml") { saida.push(c); }
            }
        }
        let raiz = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("installer").join("winget");
        // os manifestos ficam só na pasta de desenvolvimento (não vão para o repositório público, onde o Actions roda):
        // lá o teste não tem o que ler e passa adiante
        if !raiz.is_dir() { eprintln!("sem {}: nada a conferir", raiz.display()); return; }
        let mut manifestos = vec![];
        achar(&raiz, &mut manifestos);
        assert!(!manifestos.is_empty(), "nenhum manifesto do winget em {}", raiz.display());
        let mut conferidas = 0;
        for m in &manifestos {
            let texto = fs::read_to_string(m).unwrap();
            let janela_propria = texto.contains("NestedInstallerType: exe");   // da 1.16 em diante (antes, o Inno)
            for linha in texto.lines() {
                let l = linha.trim();
                for chave in ["Silent:", "SilentWithProgress:"] {
                    if let Some(v) = l.strip_prefix(chave) {
                        let args: Vec<String> = v.split_whitespace().map(str::to_string).collect();
                        if janela_propria {
                            assert!(!mostra_janela_de_progresso(&args), "{} {chave} {v} abriria a janela", m.display());
                            conferidas += 1;
                        }
                    }
                }
            }
        }
        assert!(conferidas >= 2, "nenhuma opção conferida");
    }
}
