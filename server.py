# Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
"""Giz Livre — servidor local (só biblioteca padrão).

Serve a interface em app/ e grava os quadros em quadros/ como arquivos JSON + miniatura PNG.
Também: converte PowerPoint em imagens (via o próprio PowerPoint, por COM) e monta PDFs a partir das páginas.
Uso:  python server.py [--porta 8765] [--sem-janela] [--dados PASTA] [--sem-auto-encerrar]
"""
import argparse
import http.cookies
import base64
import hashlib
import contextlib
import copy
import json
import math
import os
import re
import secrets
import shutil
import socket
import ssl   # HTTPS da atualização; importado aqui para o PyInstaller levar o módulo junto
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.parse
import webbrowser
import zipfile
import zlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WINDOWS = sys.platform == "win32"
MAC = sys.platform == "darwin"
CONGELADO = getattr(sys, "frozen", False)          # rodando como GizLivre.exe (PyInstaller)
# janela própria (P60): o GizLivre.exe (Tauri) roda este arquivo no Python embutido oficial e mostra a página na janela
# dele; GIZ_LIVRE_PASTA é a pasta do programa (onde ficam o GizLivre.exe e o portatil.txt)
JANELA_PROPRIA = os.environ.get("GIZ_LIVRE_JANELA") == "1" and bool(os.environ.get("GIZ_LIVRE_PASTA"))
INSTALADO = CONGELADO or JANELA_PROPRIA             # o programa montado, e não o código-fonte
PACOTE = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
RAIZ = (Path(sys.executable).resolve().parent if CONGELADO else
        Path(os.environ["GIZ_LIVRE_PASTA"]).resolve() if JANELA_PROPRIA else Path(__file__).resolve().parent)
APP = PACOTE / "app"


def pasta_documentos() -> Path:
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as k:
            return Path(os.path.expandvars(winreg.QueryValueEx(k, "Personal")[0]))
    except Exception:
        return Path.home() / "Documents"


def pasta_dados_padrao() -> Path:
    # código-fonte ou cópia portátil (arquivo portatil.txt ao lado do exe): quadros/ ao lado do programa
    if not INSTALADO or (RAIZ / "portatil.txt").exists():
        return RAIZ / "quadros"
    docs = pasta_documentos()
    nova, antiga = docs / "Giz Livre" / "quadros", docs / "Lousa Digital" / "quadros"
    if not nova.exists() and antiga.exists():   # o programa se chamava "Lousa Digital" antes da 1.0.0: leva os quadros junto
        try:
            nova.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(antiga), str(nova))
        except OSError:
            return antiga
    return nova   # instalado: em Documentos


DADOS = pasta_dados_padrao()
LIXEIRA = DADOS / "lixeira"
VERSAO = "1.22.0"
# nomes reservados do Windows (CON, NUL, COM1...) não viram nome de arquivo; \Z e não $, que aceita uma quebra de linha no fim
ID_OK = re.compile(r"^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\Z)[A-Za-z0-9_-]{1,64}\Z", re.IGNORECASE)
# arquivo da lixeira: <id>_<AAAAMMDD-HHMMSS>[-n] (o DELETE dá esse nome); barra e ponto nunca passam
LIXO_OK = re.compile(r"^([A-Za-z0-9_-]{1,64})_(\d{8}-\d{6})(?:-\d{1,4})?\Z")
ASSET_OK = re.compile(r"^[0-9a-f]{40}\.(png|jpg)\Z")
TIPOS = {"png": "image/png", "jpg": "image/jpeg"}
MB = 1024 * 1024
LIMITES = {"boards": 200 * MB, "thumbs": 5 * MB, "assets": 40 * MB, "pptx": 300 * MB, "pdf": 300 * MB, "ocr": 2 * MB,
           "agente": 1 * MB, "outros": 64 * 1024,
           "marcadores": 4 * MB}   # renomear um grupo manda um item por marcador (provas da 1.17.0, D4)
TOKEN = secrets.token_hex(16)        # token da sessão: só a página servida por ESTE servidor o conhece
TRAVA_PPTX = threading.Semaphore(1)  # conversões pesadas: uma de cada vez
PPTX_DESCOMPACTADO_MAX = 1536 * MB      # soma declarada dos arquivos dentro de uma apresentação (checar_pptx)
TRAVA_OCR = threading.Semaphore(2)
TRAVA_PACOTE = threading.Lock()     # um pacote trazido de cada vez
PORTA = 8765
ULTIMA_ATIVIDADE = time.time()
TRAVAS: dict[str, threading.Lock] = {}
TRAVA_GERAL = threading.Lock()


ID_RESERVADOS: set = set()   # ids escolhidos por quem vai publicar um quadro novo, antes de o arquivo existir


# ---- caminho dentro da pasta (triagem do CodeQL, 25/11/2026) ----
# Todo nome que chega de um pedido já passa por uma regra fechada (ID_OK, LIXO_OK, PDF_PENDENTE_OK, ASSET_OK) antes de
# virar caminho. Esta é a segunda camada, num lugar só: o nome é uma parte só (sem barra, sem ".." e sem ":"), não é
# nome reservado do Windows nem com extensão ("con.json"), e o caminho montado fica dentro da pasta. Não segue link
# simbólico de propósito: um link dentro da pasta de dados só existe se o próprio professor o fizer no PC dele.
NOME_ARQUIVO_OK = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\Z")
RESERVADO_WINDOWS = re.compile(r"^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(?:\.|\Z)", re.IGNORECASE)


class CaminhoRecusado(ValueError):
    """Nome que sairia da pasta ou viraria um dispositivo do Windows: nunca chega ao disco."""


def dentro_da_pasta(raiz: Path, nome: str) -> Path:
    if (not isinstance(nome, str) or not NOME_ARQUIVO_OK.match(nome) or ".." in nome or nome.endswith(".")
            or RESERVADO_WINDOWS.match(nome)):
        raise CaminhoRecusado(f"nome de arquivo recusado: {nome!r}"[:200])
    base = os.path.normpath(os.path.abspath(raiz))
    alvo = os.path.normpath(os.path.join(base, nome))
    if not alvo.startswith(base + os.sep) or os.path.dirname(alvo) != base:
        raise CaminhoRecusado(f"caminho fora da pasta: {nome!r}"[:200])
    return Path(alvo)


def arq_quadro(bid: str, ext: str = ".json") -> Path:
    """O arquivo de um quadro (.json) ou da miniatura dele (.png) na pasta dos quadros."""
    if not isinstance(bid, str) or not ID_OK.match(bid) or ext not in (".json", ".png"):
        raise CaminhoRecusado(f"id de quadro recusado: {bid!r}"[:200])
    return dentro_da_pasta(DADOS, bid + ext)


def arq_lixeira(nome: str, ext: str = ".json") -> Path:
    """Um quadro (ou a miniatura dele) na lixeira: <id>_<AAAAMMDD-HHMMSS>[-n]."""
    if not isinstance(nome, str) or not LIXO_OK.match(nome) or ext not in (".json", ".png"):
        raise CaminhoRecusado(f"nome da lixeira recusado: {nome!r}"[:200])
    return dentro_da_pasta(LIXEIRA, nome + ext)


def trava(bid: str) -> threading.Lock:
    with TRAVA_GERAL:
        return TRAVAS.setdefault(bid, threading.Lock())


def id_ocupado(bid: str) -> bool:
    # só o quadro ocupa o id: uma miniatura que ficou para trás (o apagar dela falhou) prendia o id, e restaurar
    # voltava com outro; quem publica tira a avulsa (id_publicavel), e a galeria não mostra miniatura mais velha
    return arq_quadro(bid).exists()


@contextlib.contextmanager
def id_publicavel(candidatos):
    """Contrato único de quem publica um quadro com id novo (restauração, agente de IA, cópia na importação): escolhe,
    sob a TRAVA_GERAL, o primeiro candidato livre (sem arquivo e sem reserva), reserva-o, pega a trava dele (a mesma da
    gravação e da criação na revisão 0) e confere de novo; se alguém publicou o id no meio, passa ao seguinte. O bloco
    recebe o id com a trava pega e grava ali. Antes, cada escritor escolhia do seu jeito e só a restauração conferia
    de novo (auditorias da rc.3 e da rc.4, GL-RC3-S01)."""
    while True:
        with TRAVA_GERAL:
            bid = next(candidatos)
            while bid in ID_RESERVADOS or id_ocupado(bid):
                bid = next(candidatos)
            ID_RESERVADOS.add(bid)
        try:
            with trava(bid):
                if id_ocupado(bid):
                    continue
                if not avulsa_resolvida(arq_quadro(bid, ".png")):
                    continue   # a avulsa não sai e viraria a prévia do quadro novo: vai para o candidato seguinte
                yield bid
                return
        finally:
            with TRAVA_GERAL:
                ID_RESERVADOS.discard(bid)


def token_matches(recebido: str, esperado: str) -> bool:
    # compare_digest entre strings só aceita ASCII; entrada inválida deve dar erro HTTP.
    return recebido.isascii() and secrets.compare_digest(recebido, esperado)


# D9 (19/11/2026): com a pasta dos quadros no OneDrive, o os.replace às vezes dá PermissionError [WinError 5] por um
# instante (o OneDrive ou o antivírus está lendo o arquivo). Para o quadro e a miniatura (os arquivos da pasta dos
# quadros), tenta de novo algumas vezes com espera curta (cerca de 1,4 s no total, dentro do prazo de 3 s da gravação)
# e anota no giz-livre.log; os outros arquivos continuam com uma tentativa só.
ESPERAS_PRESO = (0.05, 0.1, 0.2, 0.4, 0.6)


def trocar_com_paciencia(tmp: str, caminho: Path) -> None:
    paciencia = caminho.parent == DADOS and caminho.suffix in (".json", ".png")
    for n, espera in enumerate((*ESPERAS_PRESO, None) if paciencia else (None,), 1):
        try:
            os.replace(tmp, caminho)
            if n > 1:
                diario(f"gravação de {caminho.name}: o arquivo estava preso (OneDrive ou antivírus); deu certo na tentativa {n}")
            return
        except PermissionError as e:
            if espera is None:
                if paciencia:
                    diario(f"gravação de {caminho.name}: o arquivo continuou preso depois de {n} tentativas ({e})")
                raise
            time.sleep(espera)


# 01/12/2026 (aviso "Failed to fetch" ao desenhar o PDF do agente no PC do professor): ler um arquivo que o OneDrive ou o
# antivírus está segurando dá PermissionError por um instante. Na leitura do PDF do agente, tenta de novo com espera curta
# (cerca de 3 s no total) e anota no diário; se continuar preso, quem chamou responde com um erro que a página entende.
ESPERAS_LER_PRESO = (0.1, 0.2, 0.4, 0.8, 1.5)


def ler_com_paciencia(arq: Path) -> bytes:
    for n, espera in enumerate((*ESPERAS_LER_PRESO, None), 1):
        try:
            dados = arq.read_bytes()
            if n > 1:
                diario(f"leitura de {arq.name}: o arquivo estava preso (OneDrive ou antivírus); deu certo na tentativa {n}")
            return dados
        except PermissionError as e:
            if espera is None:
                diario(f"leitura de {arq.name}: o arquivo continuou preso depois de {n} tentativas ({e})")
                raise
            time.sleep(espera)


def gravar_atomico(caminho: Path, dados: bytes) -> None:
    fd, tmp = tempfile.mkstemp(dir=caminho.parent, prefix=caminho.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(dados)
            f.flush()
            os.fsync(f.fileno())
        trocar_com_paciencia(tmp, caminho)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def apagar_ou_registrar(arq: Path) -> bool:
    """Apaga um arquivo que pode não existir. Se não der (antivírus ou indexador segurando), o erro vai para o
    giz-livre.log em vez de sumir calado."""
    try:
        arq.unlink(missing_ok=True)
        return True
    except OSError as e:
        registrar(e)
        return False


def avulsa_resolvida(arq: Path) -> bool:
    """Tira a miniatura avulsa de um id que vai receber outro quadro. Se ela não sair (antivírus segurando) e não
    tiver a marca do conteúdo (de antes da 1.16.2, ou ilegível), o id não serve: pela regra da hora, ela viraria a
    prévia do quadro novo (provas da 1.16.1, P6). A marcada pode ficar: é de outro conteúdo e não aparece."""
    if apagar_ou_registrar(arq) or not arq.exists():
        return True
    try:
        return bool(MARCA_LIDA.search(arq.read_bytes()))
    except OSError:
        return False


TOLERANCIA_MINIATURA = 2.0   # s: um pendrive em FAT32 guarda a hora do arquivo de 2 em 2 s
# o que muda sem a prévia mudar: renomear, mudar de pasta, salvar sem mexer no desenho
FORA_DA_PREVIA = ("title", "folder", "_meta", "_rev", "updated", "view", "novo", "marcadores", "_mkv")   # "novo": marca da criação (P63)
MARCA_MINIATURA = b"giz-conteudo"
MARCA_LIDA = re.compile(rb"tEXt" + MARCA_MINIATURA + rb"\x00([0-9a-f]{64})")
MARCA_ANTIGA = re.compile(rb"[\x00-\xff]{4}tEXt" + MARCA_MINIATURA + rb"\x00[0-9a-f]{64}[\x00-\xff]{4}")
MARCAS: dict[str, tuple] = {}   # id -> (mtime_ns, tamanho, impressão lida da PNG): a galeria não relê as que não mudaram


def impressao_conteudo(board: dict) -> str:
    """SHA-256 do que aparece na prévia do quadro (tudo menos FORA_DA_PREVIA)."""
    b = {k: v for k, v in board.items() if k not in FORA_DA_PREVIA}
    return hashlib.sha256(json.dumps(b, sort_keys=True, ensure_ascii=False, allow_nan=False,
                                     separators=(",", ":")).encode("utf-8")).hexdigest()


def marcar_miniatura(png: bytes, impressao: str) -> bytes:
    """A PNG com a impressão do conteúdo de que ela é a prévia, num pedaço de texto (tEXt) antes do IEND; o
    navegador ignora o pedaço. Uma marca anterior sai. O que não termina num IEND (não é PNG inteira) ganha a marca no
    fim, para valer a mesma regra."""
    png = MARCA_ANTIGA.sub(b"", png)
    dados = MARCA_MINIATURA + b"\x00" + impressao.encode("ascii")
    pedaco = len(dados).to_bytes(4, "big") + b"tEXt" + dados + zlib.crc32(b"tEXt" + dados).to_bytes(4, "big")
    fim = len(png) - 12   # o IEND: 4 bytes de tamanho (zero), o tipo e 4 de CRC
    if png[:8] == b"\x89PNG\r\n\x1a\n" and fim >= 8 and png[fim:fim + 8] == b"\x00\x00\x00\x00IEND":
        return png[:fim] + pedaco + png[fim:]
    return png + pedaco


def marca_da_miniatura(bid: str, st) -> str | None:
    chave = (st.st_mtime_ns, st.st_size)
    guardada = MARCAS.get(bid)
    if guardada and guardada[:2] == chave:
        return guardada[2]
    achadas = MARCA_LIDA.findall(arq_quadro(bid, ".png").read_bytes())
    marca = achadas[-1].decode("ascii") if achadas else None
    with TRAVA_GERAL:
        MARCAS[bid] = (*chave, marca)
    return marca


def miniatura_vale(bid: str, resumo: dict) -> bool:
    """A miniatura só aparece se for do conteúdo de agora: a impressão gravada nela tem de bater com a do quadro.
    Antes valia a hora do arquivo, com 2 s de folga, e passavam a velha gravada logo antes de uma queda e a órfã de
    outro quadro no mesmo id (provas da 1.16.1, B2 e C2). A miniatura sem marca (de antes da 1.16.2) segue a regra da
    hora até a página fazer outra ao fechar o quadro."""
    try:
        st = arq_quadro(bid, ".png").stat()
        marca = marca_da_miniatura(bid, st)
    except OSError:
        return False
    if marca:
        return marca == resumo.get("_conteudo")
    return st.st_mtime >= numero(resumo.get("updated")) / 1000 - TOLERANCIA_MINIATURA


def gravar_miniatura(bid: str, png: bytes, board: dict | None = None) -> bool:
    """Grava a miniatura de um quadro que acabou de ser gravado. Ela é só a prévia da galeria (a página faz outra ao
    fechar o quadro): se falhar, o quadro continua gravado e o pedido não vira erro, que faria a página tentar de novo
    com a revisão velha e cair num falso conflito. A de antes sai, para a galeria não mostrar outro conteúdo."""
    alvo = arq_quadro(bid, ".png")
    try:
        if board is None:   # quem chama sem o quadro: o que está gravado
            board = json.loads(arq_quadro(bid).read_text(encoding="utf-8"))
        gravar_atomico(alvo, marcar_miniatura(png, impressao_conteudo(board)))
        return True
    except (OSError, ValueError) as e:
        registrar(e)
        apagar_ou_registrar(alvo)
        return False


def mover_para_lixeira(bid: str) -> str | None:
    """Excluir pela galeria (e, desde o F2, pelo agente): o quadro e a miniatura vão para a lixeira, de onde a galeria
    restaura. Devolve o nome na lixeira (None se o quadro já não estava lá). Nunca apaga de vez."""
    carimbo = time.strftime("%Y%m%d-%H%M%S")
    with trava(bid):
        nome = f"{bid}_{carimbo}"
        n = 1   # dois envios do mesmo quadro no mesmo segundo (excluir, desfazer, excluir): não sobrescreve
        while arq_lixeira(nome).exists() or arq_lixeira(nome, ".png").exists():
            n += 1
            nome = f"{bid}_{carimbo}-{n}"
        # troca dentro do mesmo disco (a lixeira fica na pasta dos quadros): ou o quadro foi, ou ficou; um mover que
        # vira copiar e apagar podia deixá-lo nos dois lugares
        movido = False
        if arq_quadro(bid).exists():
            try:
                os.replace(arq_quadro(bid), arq_lixeira(nome))
            except OSError as e:
                registrar(e)
                raise
            movido = True
        mover_miniatura(arq_quadro(bid, ".png"), arq_lixeira(nome, ".png"))
    return nome if movido else None


def mudar_nome_ou_pasta(bid: str, titulo: str | None, pasta: str | None) -> dict:
    """Renomear e mudar de pasta (galeria e, desde o F2, o agente): só o nome e a pasta, sem mexer no desenho, na data
    de edição nem na revisão; o contador _meta faz uma janela aberta manter o nome novo ao salvar."""
    arq = arq_quadro(bid)
    with trava(bid):
        if not arq.exists():
            raise FileNotFoundError(bid)
        with open(arq, encoding="utf-8") as f:
            board = json.load(f)
        if pasta is not None:
            if pasta:
                board["folder"] = pasta
            else:
                board.pop("folder", None)
        if titulo is not None:
            board["title"] = titulo
        meta = board.get("_meta", 0)
        board["_meta"] = (meta if type(meta) is int else 0) + 1
        gravar_atomico(arq, json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    return board


def mover_miniatura(origem: Path, destino: Path) -> None:
    """Leva a miniatura junto com o quadro que acabou de ser movido (para a lixeira ou de volta). Se ela não for, sai:
    deixada para trás, ficava solta, ocupando o id na galeria ou esquecida na lixeira."""
    if not origem.is_file():
        return
    try:
        os.replace(origem, destino)
    except OSError as e:
        registrar(e)
        apagar_ou_registrar(origem)


def limpar_miniaturas_soltas() -> int:
    """Apaga miniaturas sem quadro, na galeria ou na lixeira. Só ficam assim se o programa morrer entre mover o quadro
    e mover a miniatura (excluir e restaurar); a da galeria ainda ocupava o id. Roda ao abrir, junto com os pedidos:
    cada uma é conferida de novo com as travas que excluir e restaurar usam, na mesma ordem."""
    apagadas = 0
    soltas = [(None, p.stem, p) for p in DADOS.glob("*.png")]
    soltas += [(m.group(0), m.group(1), p) for p in LIXEIRA.glob("*.png") if (m := LIXO_OK.match(p.stem))]
    for nome, bid, png in soltas:
        if not ID_OK.match(bid):
            continue
        with contextlib.ExitStack() as travas:
            if nome:
                travas.enter_context(trava("lixeira:" + nome))
            travas.enter_context(trava(bid))
            with TRAVA_GERAL:
                reservado = nome is None and bid in ID_RESERVADOS
            if reservado or png.with_suffix(".json").exists() or not png.is_file():
                continue
            if apagar_ou_registrar(png):
                apagadas += 1
    if apagadas:
        diario(f"apagadas {apagadas} miniaturas sem quadro deixadas por um encerramento brusco")
    return apagadas


def limpar_temporarios(pasta: Path, idade_s: float = 120) -> int:
    """Apaga os temporários de gravar_atomico que uma queda brusca deixou (o programa morreu entre criar o .tmp e trocar
    pelo arquivo final; o arquivo final continua inteiro). Só os com mais de `idade_s`, para nunca pegar uma gravação
    em andamento. Achado na bateria de testes de 28/10/2026 (teste C2). Na pasta de cima (que, com --dados, pode ser de
    outro programa), só o temporário do preferencias.json, o único arquivo do Giz gravado lá (auditoria de 29/10/2026)."""
    apagados, agora = 0, time.time()
    nossos = r".+\.(json|png|jpg|txt)\.[A-Za-z0-9_]+\.tmp"
    for raiz, padrao in ((pasta, nossos), (pasta / "assets", nossos), (pasta.parent, r"preferencias\.json\.[A-Za-z0-9_]+\.tmp")):
        try:
            candidatos = list(raiz.glob("*.tmp"))
        except OSError:
            continue
        for arq in candidatos:
            try:
                if re.fullmatch(padrao, arq.name) and agora - arq.stat().st_mtime > idade_s:
                    arq.unlink()
                    apagados += 1
            except OSError:
                pass
    if apagados:
        diario(f"apagados {apagados} arquivos temporários deixados por um encerramento brusco")
    return apagados


RESUMOS: dict[str, tuple] = {}     # id -> (mtime_ns, tamanho, resumo): a galeria não relê quadros que não mudaram


# Pastas dentro de pastas (01/12/2026): o campo `folder` do quadro é o caminho, com "/" entre os níveis
# ("Física/2026/Turma A"). Sem migração: o quadro antigo guarda o mesmo texto e abre igual; uma versão antiga do Giz
# mostra o caminho como uma pasta só. Até 5 níveis e 80 caracteres por nome.
PASTA_NIVEIS = 5
PASTA_NOME_MAX = 80


def _limpar_nome_pasta(s: str) -> str:
    return re.sub(r"\s+", " ", "".join(c for c in s if c.isprintable())).strip()[:PASTA_NOME_MAX]


def nome_pasta(valor) -> str:
    """Caminho de pasta lido de um quadro gravado (campo `folder`): cada nome sem controles, espaços simples, até 80
    caracteres; partes vazias, "." e ".." nunca ficam. Leitura tolerante: um quadro antigo nunca deixa de abrir nem
    de salvar por causa da pasta (quem manda um caminho novo passa pelo caminho_pasta, que recusa). Vazio = sem pasta."""
    if not isinstance(valor, str):
        return ""
    partes = [_limpar_nome_pasta(p) for p in valor.split("/")]
    return "/".join(p for p in partes if p and p not in (".", ".."))


def caminho_pasta(valor) -> str:
    """Caminho de pasta pedido pela galeria ou pelo agente (mover, renomear, criar): recusa parte vazia ("//", "/" no
    começo ou no fim), "." e "..", nome com mais de 80 caracteres e mais de 5 níveis. "" = sem pasta."""
    if not isinstance(valor, str):
        raise ValueError("pasta: um texto, com / entre os níveis (vazio = sem pasta)")
    valor = valor.strip()
    if not valor:
        return ""
    partes = []
    for bruto in valor.split("/"):
        p = re.sub(r"\s+", " ", "".join(c for c in bruto if c.isprintable())).strip()
        if not p or p in (".", ".."):
            raise ValueError(f"pasta {valor[:120]!r}: caminho inválido (parte vazia, \".\" ou \"..\")")
        if len(p) > PASTA_NOME_MAX:
            raise ValueError(f"pasta: nome com mais de {PASTA_NOME_MAX} caracteres")
        partes.append(p)
    if len(partes) > PASTA_NIVEIS:
        raise ValueError(f"pasta: no máximo {PASTA_NIVEIS} níveis")
    return "/".join(partes)


def niveis_pasta(caminho: str) -> int:
    return len(caminho.split("/")) if caminho else 0


def pasta_dentro(caminho: str, de: str) -> bool:
    """O caminho é a pasta `de` ou fica dentro dela (filha, neta...)."""
    return bool(de) and (caminho == de or caminho.startswith(de + "/"))


def pasta_do_agente(valor) -> str:
    """Caminho de pasta mandado por um agente de IA ("A/B"): a mesma regra do caminho_pasta, com a recusa do agente."""
    try:
        return caminho_pasta(valor)
    except ValueError as e:
        raise RecusaAgente(str(e))


def mover_pasta(de: str, para: str, extras: list | None = None) -> list:
    """Renomear ou mover uma pasta: ela e tudo o que tem dentro (filhas, netas) vão para `para` (caminho completo
    novo). Se `para` já existir, as duas se juntam (a galeria confirma antes). Devolve [[id, pasta de antes], ...]
    para o Desfazer. `extras`: as pastas vazias que a galeria conhece, só para conferir os níveis."""
    de, para = caminho_pasta(de), caminho_pasta(para)
    if not de or not para:
        raise ValueError("pasta: de onde e para onde")
    if de == para:
        return []
    if pasta_dentro(para, de):
        raise ValueError("Uma pasta não pode ir para dentro dela mesma nem de uma pasta dela.")
    quadros = [(b["id"], b.get("folder", "")) for b in listar_quadros() if pasta_dentro(b.get("folder", ""), de)]
    fundo = max([niveis_pasta(f) for _, f in quadros] + [niveis_pasta(e) for e in (extras or [])
                                                        if isinstance(e, str) and pasta_dentro(nome_pasta(e), de)]
                + [niveis_pasta(de)])
    altura = fundo - niveis_pasta(de) + 1   # quantos níveis a pasta ocupa, contando ela
    if niveis_pasta(para) - 1 + altura > PASTA_NIVEIS:
        sobram = PASTA_NIVEIS - (niveis_pasta(para) - 1)
        raise ValueError(f"Não cabe: esta pasta tem {altura} nível(is) com as de dentro, e ali só sobram {sobram} "
                         f"(o máximo são {PASTA_NIVEIS}). Nada foi mudado.")
    feitos = []
    for bid, antes in quadros:
        try:
            mudar_nome_ou_pasta(bid, None, para + antes[len(de):])
            feitos.append([bid, antes])
        except FileNotFoundError:
            continue   # saiu (lixeira) enquanto isso
    return feitos


# Pasta para a lixeira (D2 das pastas aninhadas): os quadros dela e das filhas vão para a lixeira, cada um como sempre
# foi, e um arquivo do grupo em lixeira/pastas/<grupo>.json guarda o caminho, os nomes na lixeira, as pastas vazias e
# a cor e o ícone, para "Restaurar a pasta" devolver tudo. Cada quadro também volta sozinho, pelo cartão dele.
GRUPO_OK = re.compile(r"^p\d{8}-\d{6}-[0-9a-f]{6}\Z")


def arq_grupo_lixeira(grupo: str) -> Path:
    if not isinstance(grupo, str) or not GRUPO_OK.match(grupo):
        raise CaminhoRecusado(f"grupo da lixeira recusado: {grupo!r}"[:200])
    return dentro_da_pasta(dentro_da_pasta(LIXEIRA, "pastas"), grupo + ".json")


def pasta_para_lixeira(caminho: str, vazias=None, aparencia=None) -> dict:
    caminho = caminho_pasta(caminho)
    if not caminho:
        raise ValueError("pasta: qual")
    vazias = [nome_pasta(v) for v in (vazias or []) if isinstance(v, str)]
    vazias = sorted({v for v in vazias if pasta_dentro(v, caminho)})
    aparencia = {nome_pasta(k): {c: v for c, v in a.items() if c in ("cor", "icone") and isinstance(v, str) and len(v) < 40}
                 for k, a in (aparencia or {}).items() if isinstance(k, str) and isinstance(a, dict)}
    aparencia = {k: a for k, a in aparencia.items() if a and pasta_dentro(k, caminho)}
    grupo = f"p{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"
    nomes = []
    for b in listar_quadros():
        if pasta_dentro(b.get("folder", ""), caminho):
            nome = mover_para_lixeira(b["id"])
            if nome:
                nomes.append(nome)
    arq = arq_grupo_lixeira(grupo)
    arq.parent.mkdir(exist_ok=True)
    gravar_atomico(arq, json.dumps({"grupo": grupo, "caminho": caminho, "quando": int(time.time() * 1000),
                                    "nomes": nomes, "vazias": vazias, "aparencia": aparencia},
                                   ensure_ascii=False).encode("utf-8"))
    return {"grupo": grupo, "caminho": caminho, "quadros": len(nomes)}


def grupos_lixeira() -> list:
    """As pastas inteiras na lixeira (mais recente primeiro), com os quadros delas que ainda estão lá."""
    pasta = LIXEIRA / "pastas"
    lista = []
    for arq in (pasta.glob("*.json") if pasta.is_dir() else []):
        if not GRUPO_OK.match(arq.stem):
            continue
        try:
            g = json.loads(arq.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        nomes = [n for n in g.get("nomes", []) if isinstance(n, str) and LIXO_OK.match(n) and arq_lixeira(n).is_file()]
        vazias = [v for v in g.get("vazias", []) if isinstance(v, str)]
        if not nomes and not vazias:
            continue   # tudo já voltou, um por um
        lista.append({"grupo": arq.stem, "caminho": nome_pasta(g.get("caminho")), "quando": numero(g.get("quando")),
                      "nomes": nomes, "vazias": vazias, "aparencia": g.get("aparencia") or {}})
    lista.sort(key=lambda x: (x["quando"], x["grupo"]), reverse=True)
    return lista


def esquecer_grupo_lixeira(grupo: str) -> None:
    apagar_ou_registrar(arq_grupo_lixeira(grupo))


def numero(v) -> float:
    """Número finito vindo de um JSON; qualquer outra coisa vira 0."""
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else 0


# ---- marcadores (P65): um ponto do quadro guardado com nome e grupo, como a fita de um livro ----
# Moram dentro do próprio quadro (campo "marcadores"), então acompanham renomear, mudar de pasta, a lixeira e o pacote
# de Levar quadros. Só mudam por /api/marcadores, sob a trava do quadro: o salvamento do editor mantém os do arquivo
# (uma janela aberta antes não desfaz o que a galeria mudou). Os grupos (nome, cor, ordem) ficam num arquivo à parte.
MARCADOR_ID = re.compile(r"^[A-Za-z0-9_-]{1,40}\Z")
COR_OK = re.compile(r"^#[0-9a-fA-F]{6}\Z")
MINI_OK = re.compile(r"^/assets/[0-9a-f]{40}\.(png|jpg)\Z")
MAX_MARCADORES = 500
GRUPOS_MARCADORES = "marcadores.grupos"   # não é .json: a galeria trata todo .json da pasta como quadro


def _numero_finito(v) -> bool:
    return type(v) in (int, float) and math.isfinite(v)


def limpar_marcador(m) -> dict | None:
    """O marcador como o programa grava, ou None se estiver danificado (vem do editor, da galeria ou de um pacote)."""
    if not isinstance(m, dict) or not isinstance(m.get("id"), str) or not MARCADOR_ID.match(m["id"]):
        return None
    if not all(_numero_finito(m.get(k)) for k in ("cx", "cy", "w")) or m["w"] <= 0:
        return None
    r = {"id": m["id"], "nome": str(m.get("nome") or "Marcador").strip()[:120] or "Marcador",
         "cx": m["cx"], "cy": m["cy"], "w": m["w"]}
    if isinstance(m.get("grupo"), str) and MARCADOR_ID.match(m["grupo"]):
        r["grupo"] = m["grupo"]
        r["grupoNome"] = str(m.get("grupoNome") or "").strip()[:60]
    if isinstance(m.get("cor"), str) and COR_OK.match(m["cor"]):
        r["cor"] = m["cor"].lower()
    if type(m.get("pagina")) is int and 0 < m["pagina"] <= 10000:
        r["pagina"] = m["pagina"]
    for k in ("ordem", "criado"):
        if _numero_finito(m.get(k)):
            r[k] = m[k]
    if isinstance(m.get("mini"), str) and MINI_OK.match(m["mini"]):
        r["mini"] = m["mini"]
    return r


def limpar_marcadores(lista) -> list:
    if not isinstance(lista, list):
        return []
    vistos, out = set(), []
    for m in lista[:MAX_MARCADORES]:
        c = limpar_marcador(m)
        if c and c["id"] not in vistos:
            vistos.add(c["id"])
            out.append(c)
    return out


def ler_grupos() -> list:
    try:
        g = json.loads((DADOS / GRUPOS_MARCADORES).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return limpar_grupos(g)


def limpar_grupos(g) -> list:
    out, vistos = [], set()
    for x in (g if isinstance(g, list) else [])[:200]:
        if isinstance(x, dict) and isinstance(x.get("id"), str) and MARCADOR_ID.match(x["id"]) and x["id"] not in vistos:
            vistos.add(x["id"])
            item = {"id": x["id"], "nome": str(x.get("nome") or "Grupo").strip()[:60] or "Grupo",
                    "cor": x["cor"].lower() if isinstance(x.get("cor"), str) and COR_OK.match(x["cor"]) else "#0f6cbd"}
            if _numero_finito(x.get("ordem")):
                item["ordem"] = x["ordem"]
            out.append(item)
    return out


def listar_marcadores() -> dict:
    """Todos os marcadores de todos os quadros da galeria (não os da lixeira), com o quadro de cada um, e os grupos.
    Um grupo que só existe nos marcadores (veio de outro computador) aparece com o nome e a cor deles."""
    marcadores = []
    for q in listar_quadros():
        r = RESUMOS.get(q["id"])
        for m in (r[2].get("_marcadores") if r else None) or []:
            marcadores.append({**m, "quadro": q["id"], "titulo": q["title"], **({"pasta": q["folder"]} if q.get("folder") else {})})
    grupos = ler_grupos()
    conhecidos = {g["id"] for g in grupos}
    for m in marcadores:
        if m.get("grupo") and m["grupo"] not in conhecidos:
            conhecidos.add(m["grupo"])
            grupos.append({"id": m["grupo"], "nome": m.get("grupoNome") or "Grupo", "cor": m.get("cor") or "#0f6cbd"})
    marcadores.sort(key=lambda m: (m.get("ordem", 0), m.get("criado", 0)))
    return {"grupos": grupos, "marcadores": marcadores}


TRAVA_GRUPOS = threading.Lock()   # os grupos dos marcadores: um arquivo para todos os quadros


def mudar_marcadores(pedido: dict) -> dict:
    """Lote vindo do editor ou da galeria: {"novos": [{"quadro", "marcador"}], "alterar": [{"quadro", "id", ...campos}],
    "apagar": [{"quadro", "id"}], "grupos": [...], "gruposMudar": [...]} (grupos: a lista inteira, ao reordenar;
    gruposMudar: só os grupos novos ou mudados, por id). Cada quadro é lido e gravado
    sob a trava dele, sem mexer na revisão nem na data de edição. Cada quadro mexido ganha +1 na versão dos marcadores
    ("_mkv"), devolvida em "versoes": a janela não aceita depois uma lista mais antiga (Ordem 25)."""
    por_quadro: dict = {}
    versoes: dict = {}
    for chave in ("novos", "alterar", "apagar"):
        for x in pedido.get(chave) or []:
            if not isinstance(x, dict) or not isinstance(x.get("quadro"), str) or not ID_OK.match(x["quadro"]):
                raise ValueError("quadro inválido")
            por_quadro.setdefault(x["quadro"], []).append((chave, x))
    if "grupos" in pedido or "gruposMudar" in pedido:
        with TRAVA_GRUPOS:
            if "grupos" in pedido:   # a lista inteira (reordenar); quem só cria ou muda um grupo manda "gruposMudar"
                grupos = limpar_grupos(pedido["grupos"])
            else:
                # D6 do pacote 1.18: "Grupo novo" mandava a lista inteira que a janela conhecia e apagava um grupo criado
                # noutra janela ou na galeria nesse meio-tempo. Aqui só os grupos citados entram ou mudam, por id
                grupos = ler_grupos()
                for g in limpar_grupos(pedido["gruposMudar"]):
                    i = next((k for k, o in enumerate(grupos) if o["id"] == g["id"]), None)
                    if i is None:
                        grupos.append(g)
                    else:
                        grupos[i] = {**grupos[i], **g}
                grupos = limpar_grupos(grupos)
            gravar_atomico(DADOS / GRUPOS_MARCADORES, json.dumps(grupos, ensure_ascii=False).encode("utf-8"))
    for bid, ops in por_quadro.items():
        arq = arq_quadro(bid)
        with trava(bid):
            if not arq.exists():
                continue   # o quadro saiu (lixeira) enquanto a galeria mexia: nada a fazer
            board = json.loads(arq.read_text(encoding="utf-8"))
            lista = limpar_marcadores(board.get("marcadores"))
            for chave, x in ops:
                if chave == "novos":
                    m = limpar_marcador(x.get("marcador"))
                    if m and all(o["id"] != m["id"] for o in lista):
                        if len(lista) >= MAX_MARCADORES:   # antes, o 501º saía "marcado" e era descartado (Ordem 21)
                            raise ValueError(f"Este quadro já tem {MAX_MARCADORES} marcadores. Apague algum para marcar outro.")
                        lista.append(m)
                elif chave == "apagar":
                    lista = [o for o in lista if o["id"] != x.get("id")]
                else:
                    for i, o in enumerate(lista):
                        if o["id"] == x.get("id"):
                            novo = limpar_marcador({**o, **{k: v for k, v in x.items() if k not in ("quadro", "id")}})
                            if novo:
                                lista[i] = novo
            board["marcadores"] = lista[:MAX_MARCADORES]
            board["_mkv"] = versoes[bid] = versao_marcadores(board) + 1
            gravar_atomico(arq, json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    return {**listar_marcadores(), "versoes": versoes}


def versao_marcadores(board: dict) -> int:
    v = board.get("_mkv", 0)
    return v if type(v) is int and v >= 0 else 0


def resumo_quadro(arq: Path) -> dict:
    st = arq.stat()
    chave = (st.st_mtime_ns, st.st_size)
    guardado = RESUMOS.get(arq.stem)
    if guardado and guardado[:2] == chave:
        return guardado[2]
    with open(arq, encoding="utf-8") as f:
        b = json.load(f)
    r = {"id": arq.stem, "title": b.get("title") or "Sem título",
         "updated": numero(b.get("updated")) or st.st_mtime * 1000,
         "mode": (b.get("layout") or {}).get("mode", "free"), "_conteudo": impressao_conteudo(b),
         "_marcadores": limpar_marcadores(b.get("marcadores"))}
    pasta = nome_pasta(b.get("folder"))
    if pasta:
        r["folder"] = pasta
    if b.get("criado_por") == "agente":   # a galeria pode mostrar que o quadro veio de um agente de IA
        r["criado_por"] = "agente"
    with TRAVA_GERAL:
        RESUMOS[arq.stem] = (*chave, r)
    return r


def listar_lixeira() -> list:
    """Quadros excluídos (mais recente primeiro): nome do arquivo, id, título, pasta, data da exclusão, miniatura."""
    lista = []
    for arq in LIXEIRA.glob("*.json"):
        m = LIXO_OK.match(arq.stem)
        if not m:
            continue
        try:
            with open(arq, encoding="utf-8") as f:
                b = json.load(f)
            quando = time.mktime(time.strptime(m.group(2), "%Y%m%d-%H%M%S")) * 1000
        except Exception:
            continue
        item = {"nome": arq.stem, "id": m.group(1), "title": str(b.get("title") or "Sem título")[:200],
                "deleted": int(quando), "thumb": arq_lixeira(arq.stem, ".png").is_file()}
        pasta = nome_pasta(b.get("folder"))
        if pasta:
            item["folder"] = pasta
        lista.append(item)
    lista.sort(key=lambda x: (x["deleted"], x["nome"]), reverse=True)
    return lista


def contar_versoes_ia(bid: str) -> int:
    """D2 do F6: quantas versões a IA deixou guardadas deste quadro (a galeria mostra "Voltar à versão antes da IA")."""
    try:
        pasta = DADOS / ".agente" / "versoes" / bid
        return sum(1 for _ in pasta.glob("*.json")) if pasta.is_dir() else 0
    except OSError:
        return 0


def listar_quadros() -> list:
    """Resumos dos quadros da galeria, o editado mais recente primeiro."""
    lista = []
    vistos = set()
    for arq in DADOS.glob("*.json"):
        if not ID_OK.match(arq.stem):
            continue
        try:
            # a miniatura muda sem o quadro mudar (e um quadro feito por agente só ganha a dele ao ser aberto):
            # confere a cada listagem, fora do resumo guardado, para a galeria não pedir imagem que não existe nem
            # mostrar a de um conteúdo anterior
            r = resumo_quadro(arq)
            lista.append({**{k: v for k, v in r.items() if not k.startswith("_")}, "thumb": miniatura_vale(arq.stem, r),
                          **({"versoes_ia": n} if (n := contar_versoes_ia(arq.stem)) else {})})
            vistos.add(arq.stem)
        except Exception:
            continue
    with TRAVA_GERAL:   # esquece os quadros que saíram da pasta (lixeira)
        for k in [k for k in RESUMOS if k not in vistos]:
            RESUMOS.pop(k, None)
    lista.sort(key=lambda x: x["updated"], reverse=True)
    return lista


# Pedidos que mudam algo (gravar quadro, imagem, pasta...) em andamento: ao sair, o servidor espera por eles. A janela
# própria sai logo depois de a página mandar o quadro, e o servidor sai junto (--pai); antes, a gravação que já tinha
# chegado era cortada no meio (auditoria de 29/10/2026, rodada 2).
EM_ANDAMENTO = 0
TRAVA_ANDAMENTO = threading.Lock()
SAINDO = False   # o servidor está saindo: a página que espera comandos da IA é liberada na hora
# 01/12/2026: o laço em que a página espera comandos da IA (F6) é um POST que fica aberto até 25 s e não grava nada.
# Contado como gravação, segurava a saída os 15 s inteiros e deixava "saindo com 1 gravação" no diário; e a porta
# ficava ocupada se o professor reabrisse logo.
NAO_GRAVAM = ("/api/agente-vivo/fila",)


def em_andamento(metodo):
    def envolto(self, *a, **kw):
        global EM_ANDAMENTO
        if str(getattr(self, "path", "")).split("?")[0] in NAO_GRAVAM:
            return metodo(self, *a, **kw)
        with TRAVA_ANDAMENTO:
            EM_ANDAMENTO += 1
        try:
            return metodo(self, *a, **kw)
        finally:
            with TRAVA_ANDAMENTO:
                EM_ANDAMENTO -= 1
    return envolto


def esperar_gravacoes(limite_s: float = 15) -> int:
    """Espera os pedidos que mudam algo terminarem (no máximo `limite_s`). Devolve quantos ainda faltavam."""
    global SAINDO
    SAINDO = True
    with VIVO_COND:   # a página que espera comandos da IA recebe "nada" agora, em vez de daqui a até 25 s
        VIVO_COND.notify_all()
    fim = time.time() + limite_s
    while EM_ANDAMENTO and time.time() < fim:
        time.sleep(0.05)
    return EM_ANDAMENTO


class Servidor(ThreadingHTTPServer):
    # A galeria pede dezenas de arquivos de uma vez; com a fila padrão (5), num PC lento os excedentes eram recusados.
    request_queue_size = 64


class Handler(SimpleHTTPRequestHandler):
    # 01/12/2026 (aviso "Failed to fetch" ao desenhar o PDF do agente no PC do professor): em HTTP/1.0 cada pedido abria
    # uma conexão e o servidor a fechava, deixando o par de portas em TIME_WAIT do lado dele (cerca de 600 ao desenhar
    # 231 páginas). Quando o Windows dava à página uma porta de cliente ainda em TIME_WAIT, a conexão nova não passava
    # (ERR_CONNECTION_TIMED_OUT) e o envio de uma página falhava. Com HTTP/1.1, a página reaproveita as conexões.
    # Regras para isso não travar nada: toda resposta diz o tamanho ou fecha a conexão (end_headers); pedido com corpo
    # que não foi lido inteiro (recusado antes) fecha a conexão, para os bytes que sobraram não virarem o pedido seguinte;
    # conexão ociosa fecha sozinha depois de `timeout` segundos (as linhas de execução são daemon: a saída não espera).
    protocol_version = "HTTP/1.1"
    timeout = float(os.environ.get("GIZ_OCIOSA_S") or 60)   # GIZ_OCIOSA_S: só nos testes

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(APP), **kw)

    def log_message(self, fmt, *args):  # silencioso
        pass

    def list_directory(self, path):   # pastas de app/ não são listadas
        self.send_error(404)
        return None

    CACHE = "no-store"   # as imagens guardadas (nome = hash do conteúdo) usam cache longo; o resto, nenhum

    def send_header(self, chave, valor):
        k = chave.lower()
        if k == "content-length":
            self._tem_tamanho = True
        elif k == "connection" and str(valor).lower() == "close":
            self._fechar_avisado = True
        super().send_header(chave, valor)

    def _corpo_sobrando(self) -> bool:
        """O pedido trouxe corpo e ele não foi lido inteiro (recusa antes de ler, ou corpo sem tamanho)."""
        h = getattr(self, "headers", None)
        if h is None or getattr(self, "_corpo_lido", False):
            return False
        return bool(h.get("Transfer-Encoding")) or (h.get("Content-Length") or "0").strip() not in ("", "0")

    def end_headers(self):
        # keep-alive só quando a página consegue saber onde a resposta acaba e nada do pedido ficou na conexão
        sem_tamanho = not getattr(self, "_tem_tamanho", False) and getattr(self, "command", "") != "HEAD"
        if (sem_tamanho or self._corpo_sobrando()) and not getattr(self, "_fechar_avisado", False):
            self.send_header("Connection", "close")
        if sem_tamanho or self._corpo_sobrando() or getattr(self, "_fechar_avisado", False):
            self.close_connection = True
        self.send_header("Cache-Control", self.CACHE)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
                         "font-src 'self' data:; script-src 'self'; worker-src 'self' blob:; connect-src 'self' data: blob:; "
                         "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        super().end_headers()

    # ---- utilidades ----
    def _host_ok(self) -> bool:
        # bloqueia DNS rebinding: só aceita os nomes locais da própria porta
        host = (self.headers.get("Host") or "").lower()
        ok = host in (f"127.0.0.1:{PORTA}", f"localhost:{PORTA}", f"[::1]:{PORTA}")
        if not ok:
            self.send_response(403)
            self.end_headers()
        return ok

    def send_response(self, *a, **kw):
        self._respondeu = True
        super().send_response(*a, **kw)

    def handle_one_request(self):
        """01/12/2026: um erro sem tratamento num pedido fechava a conexão sem resposta nenhuma; a página via só "Failed
        to fetch" e o diário ficava vazio (aviso do PDF do agente no PC do professor). Agora fica uma linha no diário e,
        se nada foi respondido ainda, a página recebe um erro em JSON que ela sabe explicar."""
        self._respondeu = self._tem_tamanho = self._fechar_avisado = self._corpo_lido = False
        try:
            super().handle_one_request()
        except (ConnectionError, TimeoutError):
            raise   # a página foi embora ou o pedido não chegou inteiro: não há a quem responder
        except Exception as e:
            rota = str(getattr(self, "path", "") or "").split("?")[0][:120]
            diario(f"erro sem tratamento em {getattr(self, 'command', '?')} {rota}: {type(e).__name__}: {e}"[:400])
            self.close_connection = True
            if not self._respondeu:
                preso = isinstance(e, PermissionError)
                try:
                    self._json({"erro": "um arquivo do Giz Livre está preso agora (OneDrive ou antivírus); tente de novo"
                                if preso else "erro interno do Giz Livre", "preso": preso, "falha_interna": True},
                               503 if preso else 500)
                except OSError:
                    pass

    def _atualizar_em_segundo_plano(self):
        """F8: baixa, confere e abre o instalador fora do pedido, contando cada passo em ATUALIZACAO (a barra do Sobre).
        Com o instalador na tela, o programa sai (o instalador fecha a lousa e abre a versão nova)."""
        try:
            r = instalar_atualizacao(andamento_atualizacao, CANCELAR_ATUALIZACAO.is_set)
            andamento_atualizacao("instalador", versao=r["versao"], log=r["log"], janela=r["janela"])
            # o tempo de a página ler o "instalador" e mostrar "Instalando"; o instalador fecha o programa depois
            threading.Timer(3.0, self.server.shutdown).start()
        except AtualizacaoCancelada:
            andamento_atualizacao("cancelado")
        except ValueError as e:
            andamento_atualizacao("erro", erro=str(e))
        except OSError as e:   # sem internet, GitHub fora do ar ou demora
            registrar(e)
            andamento_atualizacao("erro", erro="Não deu para falar com o GitHub agora. Confira a internet e tente de novo.")
        except Exception as e:
            registrar(e)
            andamento_atualizacao("erro", erro="Não deu para atualizar agora. Tente de novo pelo Sobre.")
        finally:
            CANCELAR_ATUALIZACAO.clear()
            TRAVA_ATUALIZACAO.release()

    def _json(self, obj, status=200):
        corpo = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(corpo)))
        self.end_headers()
        self.wfile.write(corpo)

    def _bytes(self, corpo: bytes, tipo: str, status=200):
        self.send_response(status)
        self.send_header("Content-Type", tipo)
        self.send_header("Content-Length", str(len(corpo)))
        self.end_headers()
        self.wfile.write(corpo)

    def _escrita_ok(self) -> bool:
        # bloqueia CSRF: pedido que altera dados só vale vindo da própria página do Giz Livre, com o token da sessão
        sfs = self.headers.get("Sec-Fetch-Site")
        origem = self.headers.get("Origin")
        if (sfs and sfs not in ("same-origin", "none")) or \
                (origem and origem not in (f"http://127.0.0.1:{PORTA}", f"http://localhost:{PORTA}")):
            self._json({"erro": "pedido de outra origem recusado"}, 403)
            return False
        if not token_matches(self.headers.get("X-Lousa", ""), TOKEN):
            self._json({"erro": "sessão expirada: recarregue a página do Giz Livre", "sessao": True}, 409)
            return False
        return True

    def _leitura_ok(self) -> bool:
        """Quadros, imagens e ajustes só para a própria conta: o código vem no cabeçalho X-Lousa (Giz na Tela, MCP,
        página) ou no cookie que a página ganhou com a chave de abertura (imagens e miniaturas, que não levam
        cabeçalho). Até a 1.15, qualquer programa do computador lia os quadros, até de outra conta do Windows."""
        if self._tem_acesso():
            return True
        self._json({"erro": "sem acesso: abra o Giz Livre pelo atalho desta conta"}, 401)
        return False

    def _mesma_origem(self) -> bool:
        sfs = self.headers.get("Sec-Fetch-Site")
        origem = self.headers.get("Origin")
        return not ((sfs and sfs not in ("same-origin", "none")) or
                    (origem and origem not in (f"http://127.0.0.1:{PORTA}", f"http://localhost:{PORTA}")))

    def _tem_acesso(self) -> bool:
        if token_matches(self.headers.get("X-Lousa", ""), TOKEN):
            return True
        biscoito = http.cookies.SimpleCookie()
        try:
            biscoito.load(self.headers.get("Cookie", ""))
        except http.cookies.CookieError:
            return False
        m = biscoito.get(f"giz{PORTA}")
        return bool(m and token_matches(m.value, TOKEN))

    def _canal_ok(self, rota: str) -> bool:
        # o token de agente não vale nas rotas da página: pedido com X-Agente fora de /api/agente/ é recusado
        if "X-Agente" in self.headers and not rota.startswith("/api/agente/"):
            self._json({"erro": "o token de agente só vale nas rotas /api/agente/"}, 403)
            return False
        return True

    def _agente(self, metodo: str, rota: str):
        """Rotas /api/agente/*: só com o interruptor ligado e o token de agente, nunca vindas de um navegador."""
        if self.headers.get("Origin") or self.headers.get("Sec-Fetch-Site") or self.headers.get("Sec-Fetch-Mode"):
            return self._json({"erro": "o canal dos agentes não aceita pedidos de páginas da web"}, 403)
        if "X-Lousa" in self.headers:
            return self._json({"erro": "o token da página não vale no canal dos agentes"}, 403)
        cfg = agente_config()
        if not cfg:
            return self._json({"erro": "Agentes de IA desligados no Giz Livre. Para usar, o professor liga "
                                       "\"Permitir agentes de IA\" no menu do Giz Livre."}, 403)
        if not token_matches(self.headers.get("X-Agente", ""), cfg["token"]):
            return self._json({"erro": "token de agente inválido (o interruptor foi desligado e ligado de novo?)"}, 401)
        partes = rota[len("/api/agente/"):].split("/")
        consulta = urllib.parse.parse_qs(self.path.partition("?")[2])

        def q(nome, padrao=""):
            return (consulta.get(nome) or [padrao])[0]

        def limite(padrao, maximo):
            v = q("limite", str(padrao))
            return int(num_agente({"limite": int(v) if v.isdigit() else -1}, "limite", 1, maximo))

        def precisa(nivel):
            if cfg["nivel"] < nivel:
                raise RecusaAgente(f"O nível escolhido no Giz Livre ({cfg['nivel']}, {NIVEIS[cfg['nivel']]}) não "
                                   f"permite isto; é preciso o nível {nivel} ({NIVEIS[nivel]}).", 403)

        def id_ok(bid):
            if not ID_OK.match(bid):
                raise RecusaAgente("id de quadro inválido")
            return bid

        try:
            if metodo == "GET":
                precisa(1)
                if partes == ["estado"]:
                    registrar_agente("estado")
                    return self._json({"versao": VERSAO, "nivel": cfg["nivel"], "nivel_nome": NIVEIS[cfg["nivel"]],
                                       "niveis": NIVEIS, "quadros_abertos": sorted(quadros_abertos()),
                                       "formatos": ["infinito", *FORMATOS], "controle_ao_vivo": cfg["nivel"] >= 4})
                if partes == ["quadros"]:
                    n = limite(50, 200)
                    try:
                        pasta = caminho_pasta(q("pasta"))
                    except ValueError as e:
                        raise RecusaAgente(str(e))
                    busca = q("busca").lower()
                    dentro = q("subpastas") in ("1", "true", "sim")
                    abertos = quadros_abertos()
                    lista = [{"quadro": b["id"], "titulo": b["title"], "pasta": b.get("folder", ""),
                              "modo": b["mode"], "editado": b["updated"], "aberto": b["id"] in abertos,
                              "criado_por": b.get("criado_por")}
                             for b in listar_quadros()
                             if (not pasta or b.get("folder") == pasta or (dentro and pasta_dentro(b.get("folder", ""), pasta)))
                             and busca in b["title"].lower()]
                    registrar_agente("listar_quadros")
                    return self._json({"quadros": lista[:n], "total": len(lista)})
                if len(partes) == 4 and partes[0] == "quadros" and partes[2] == "paginas" and partes[3].isdigit():
                    bid = id_ok(partes[1])   # V1: ver a página (a imagem importada e o resumo do que está por cima)
                    r = pagina_para_agente(bid, ler_quadro_disco(bid), int(partes[3]))
                    registrar_agente("ver_pagina", bid)
                    return self._json(r)
                if len(partes) == 2 and partes[0] == "quadros":
                    bid = id_ok(partes[1])
                    detalhe = q("detalhe", "resumo")
                    if detalhe not in ("resumo", "completo"):
                        raise RecusaAgente("detalhe: resumo ou completo")
                    r = quadro_para_agente(bid, ler_quadro_disco(bid), detalhe)
                    registrar_agente("ler_quadro", bid)
                    return self._json(r)
                if partes == ["procurar"]:   # F6, parte 2
                    r = procurar_quadros(q("texto")[:200], limite(30, 100))
                    registrar_agente("procurar")
                    return self._json({"achados": r, "total": len(r)})
                if partes == ["formas"]:
                    n = limite(30, 100)
                    registrar_agente("listar_formas")
                    return self._json({"formas": buscar_formas(q("busca")[:100], q("grupo")[:60], n),
                                       "grupos": sorted({f["grupo"] for f in indice()["formas"]})})
                if partes == ["modelos"]:
                    area = q("area")
                    registrar_agente("listar_modelos")
                    return self._json({"modelos": [m for m in indice()["modelos"] if not area or m["area"] == area],
                                       "areas": sorted({m["area"] for m in indice()["modelos"]})})
                raise RecusaAgente("rota", 404)
            if partes == ["imagem"]:   # F6, parte 3: PNG ou JPG cru no corpo, para a pasta de imagens
                precisa(2)
                corpo = self._corpo("pptx")
                if corpo is None:
                    return
                if len(corpo) > IMAGEM_MAX_MB * MB:
                    raise RecusaAgente(f"a imagem tem mais de {IMAGEM_MAX_MB} MB")
                dim = dimensoes_imagem(corpo)
                try:
                    src = guardar_asset(corpo)
                except ValueError:
                    raise RecusaAgente("só imagens PNG ou JPG (para WEBP, GIF e BMP, use importar_arquivo)")
                registrar_agente("imagem")
                return self._json({"src": src, "largura": dim[0] if dim else None, "altura": dim[1] if dim else None})
            if partes == ["importar"]:   # V1 (pacote 1.18): o arquivo vem cru no corpo, até 300 MB
                precisa(2)
                corpo = self._corpo("pptx")
                if corpo is None:
                    return
                r = importar_para_agente(corpo, q("nome"), q("quadro"), q("titulo"), q("paginas"), q("pasta"), cfg)
                registrar_agente("importar_arquivo:" + r["tipo"], r["quadro"])
                return self._json(r)
            corpo = self._corpo("agente")
            if corpo is None:
                return
            try:
                spec = json.loads(corpo.decode("utf-8") or "{}",
                                  parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))
            except ValueError:
                raise RecusaAgente("JSON inválido")
            if not isinstance(spec, dict):
                raise RecusaAgente("esperado um objeto JSON")
            precisa(2)
            if partes == ["quadros"]:
                r = criar_quadro_agente(spec)
                registrar_agente("criar_quadro", r["quadro"])
                return self._json(r)
            if len(partes) == 3 and partes[0] == "quadros" and partes[2] in ("lixeira", "renomear"):
                # F2 (17/11/2026): mover para a lixeira (restaura pela galeria) e renomear, com as regras das outras
                # gravações do agente; nunca apagar de vez nem esvaziar a lixeira
                bid = id_ok(partes[1])
                conferir_quadro_para_agente(bid, cfg)
                if partes[2] == "lixeira":
                    try:
                        nome = mover_para_lixeira(bid)
                    except OSError:
                        raise RecusaAgente("não consegui mover agora; o quadro continua na galeria", 500)
                    registrar_agente("mover_para_lixeira", bid)
                    return self._json({"quadro": bid, "lixeira": nome, "observacao": "o quadro está na lixeira da "
                                       "galeria; o professor restaura por lá (nada foi apagado de vez)"})
                titulo = re.sub(r"\s+", " ", texto_limpo(spec.get("titulo"), 200, "titulo", linhas=False)).strip()
                if not titulo:
                    raise RecusaAgente("titulo: obrigatório")
                try:
                    board = mudar_nome_ou_pasta(bid, titulo, None)
                except FileNotFoundError:
                    raise RecusaAgente("quadro não encontrado", 404)
                registrar_agente("renomear_quadro", bid)
                return self._json({"quadro": bid, "titulo": board.get("title", "")})
            if len(partes) == 3 and partes[0] == "quadros" and partes[2] == "exportar_pdf":   # F6, parte 5
                bid = id_ok(partes[1])
                r = exportar_pdf_agente(bid, spec)
                registrar_agente("exportar_pdf", bid)
                return self._json({**r, "quadro": bid})
            if len(partes) == 3 and partes[0] == "quadros" and partes[2] == "marcar":   # F6, parte 4
                bid = id_ok(partes[1])
                if not (cfg["nivel"] >= 4 and bid in quadros_abertos()):   # marcar acrescenta: as regras de acrescentar
                    conferir_quadro_para_agente(bid, cfg)
                r = marcar_agente(bid, spec, cfg)
                registrar_agente("marcar", bid)
                return self._json({**r, "quadro": bid})
            if len(partes) == 3 and partes[0] == "quadros" and partes[2] in ("editar", "apagar_itens", "mexer_paginas", "esconder"):
                # F6, parte 1: mudar e tirar o que existe fica no nível 4 (decisão D1)
                precisa(4)
                bid = id_ok(partes[1])
                fazer = {"editar": editar_itens, "apagar_itens": apagar_itens, "mexer_paginas": mexer_paginas,
                         "esconder": esconder_itens}[partes[2]]
                r = alterar_quadro(bid, cfg, lambda b: fazer(b, spec))
                registrar_agente(partes[2], bid)
                r["quadro"] = bid
                return self._json(r)
            if len(partes) == 3 and partes[0] == "quadros" and partes[2] == "pasta":   # F6, parte 2
                bid = id_ok(partes[1])
                if not (cfg["nivel"] >= 4 and bid in quadros_abertos()):   # no nível 4, também o quadro aberto
                    conferir_quadro_para_agente(bid, cfg)
                elif ler_quadro_disco(bid) is None:
                    raise RecusaAgente("quadro não encontrado", 404)
                pasta = spec.get("pasta")
                if not isinstance(pasta, str):
                    raise RecusaAgente("pasta: o nome da pasta (vazio tira da pasta)")
                try:
                    pasta = caminho_pasta(pasta)
                except ValueError as e:
                    raise RecusaAgente(str(e))
                try:
                    board = mudar_nome_ou_pasta(bid, None, pasta)
                except FileNotFoundError:
                    raise RecusaAgente("quadro não encontrado", 404)
                registrar_agente("mover_para_pasta", bid)
                return self._json({"quadro": bid, "pasta": board.get("folder", "")})
            if len(partes) == 3 and partes[0] == "quadros" and partes[2] == "duplicar":   # F6, parte 2
                r = duplicar_quadro_agente(id_ok(partes[1]), spec)
                registrar_agente("duplicar_quadro", r["quadro"])
                return self._json(r)
            if len(partes) == 3 and partes[0] == "quadros" and partes[2] in ("itens", "paginas"):
                bid = id_ok(partes[1])
                if partes[2] == "paginas":
                    r = alterar_quadro(bid, cfg, lambda b: adicionar_paginas(b, spec))
                    registrar_agente("adicionar_pagina", bid)
                else:
                    pedidos = spec.get("itens")
                    if not isinstance(pedidos, list) or not 1 <= len(pedidos) <= 50 or \
                            not all(isinstance(p, dict) for p in pedidos):
                        raise RecusaAgente("itens: lista com 1 a 50 pedidos")

                    def acrescentar(board):
                        criados, avisos = [], []
                        for n, p in enumerate(pedidos, 1):   # um de cada vez: cada item entra abaixo do anterior
                            try:
                                it, aviso = item_do_agente(board, p)
                            except RecusaAgente as e:   # tudo ou nada: nada foi gravado; diz qual item falhou
                                if len(pedidos) == 1:
                                    raise
                                raise RecusaAgente(f"item {n} ({str(p.get('tipo'))[:12]}): {e}; nenhum item foi gravado",
                                                   e.status)
                            novos = it if isinstance(it, list) else [it]   # a tabela vem em vários itens
                            board["items"] = [*board["items"], *novos]
                            criados += [i["id"] for i in novos]
                            if aviso and aviso not in avisos:
                                avisos.append(aviso)
                        r = {"itens_criados": criados}
                        if avisos:
                            r["aviso"] = "; ".join(avisos)
                        if any(i.get("type") == "pendente" and i["id"] in criados for i in board["items"]
                               if isinstance(i, dict)):
                            r["observacao"] = ("fórmulas e gráficos aparecem quando o professor abrir o quadro "
                                               "no Giz Livre, que os desenha")
                        return r
                    r = alterar_quadro(bid, cfg, acrescentar)
                    registrar_agente("itens:" + ",".join(sorted({str(p.get("tipo"))[:12] for p in pedidos})), bid)
                r["quadro"] = bid
                return self._json(r)
            raise RecusaAgente("rota", 404)
        except RecusaAgente as e:
            return self._json({"erro": str(e)}, e.status)
        except TypeError as e:   # campo com tipo errado (lista no lugar de texto...): nada foi gravado
            registrar(e)
            return self._json({"erro": "um campo veio com tipo inválido; nada foi alterado"}, 400)
        except (OSError, ValueError) as e:
            registrar(e)
            return self._json({"erro": "falha ao gravar o quadro; nada foi alterado"}, 500)

    def _corpo(self, rota: str = "outros") -> bytes | None:
        try:
            n = int(self.headers.get("Content-Length", "-1"))
        except ValueError:
            n = -1
        if n < 0 or n > LIMITES.get(rota, LIMITES["outros"]):
            self._json({"erro": "tamanho do envio inválido"}, 413)
            return None
        corpo = self.rfile.read(n)
        self._corpo_lido = len(corpo) == n
        if len(corpo) != n:
            self._json({"erro": "O envio foi interrompido; nada foi gravado."}, 400)
            return None
        return corpo

    def _enviar_pacote(self):
        tmp = tempfile.gettempdir()
        if tamanho_estimado_pacote() + 50 * MB > shutil.disk_usage(tmp).free:
            return self._json({"erro": "Não há espaço livre no disco do computador para montar o arquivo."}, 507)
        with tempfile.TemporaryFile(prefix="gizlivre-pacote-") as f:
            try:
                resumo = montar_pacote(f)
            except OSError as e:
                registrar(e)
                return self._json({"erro": "Não consegui montar o arquivo com os quadros."}, 500)
            tamanho = f.tell()
            f.seek(0)
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(tamanho))
            self.send_header("Content-Disposition", 'attachment; filename="quadros-giz-livre.zip"')
            self.send_header("X-Pacote-Resumo", json.dumps(resumo, ensure_ascii=True))
            self.end_headers()
            shutil.copyfileobj(f, self.wfile, 1024 * 1024)

    def _receber_pacote(self):
        try:
            n = int(self.headers.get("Content-Length", "-1"))
        except ValueError:
            n = -1
        if n <= 0 or n > LIMITE_PACOTE:
            return self._json({"erro": "O arquivo é grande demais ou está vazio."}, 413)
        if n * 2 + 50 * MB > shutil.disk_usage(tempfile.gettempdir()).free:
            return self._json({"erro": "Não há espaço suficiente no disco para trazer este pacote."}, 507)
        with tempfile.TemporaryFile(prefix="gizlivre-pacote-") as f:
            falta = n
            while falta:   # em pedaços: o pacote nunca fica inteiro na memória
                pedaco = self.rfile.read(min(falta, 1024 * 1024))
                if not pedaco:
                    return self._json({"erro": "O envio do arquivo foi interrompido; nada foi trazido."}, 400)
                f.write(pedaco)
                falta -= len(pedaco)
            self._corpo_lido = True
            f.seek(0)
            try:
                with TRAVA_PACOTE:
                    resumo = trazer_pacote(f)
            except ValueError as e:
                return self._json({"erro": str(e)}, 400)
            except OSError as e:
                registrar(e)
                return self._json({"erro": "Não consegui ler o pacote."}, 500)
        return self._json(resumo)

    def _id(self, prefixo):
        bid = self.path[len(prefixo):].split("?")[0]
        if not ID_OK.match(bid):
            self._json({"erro": "id inválido"}, 400)
            return None
        return bid

    def _rota(self):
        global ULTIMA_ATIVIDADE
        ULTIMA_ATIVIDADE = time.time()
        return self.path.split("?")[0]

    # ---- rotas ----
    def do_GET(self):
        if not self._host_ok():
            return
        rota = self._rota()
        if not self._canal_ok(rota):
            return
        if rota.startswith("/api/agente/"):
            return self._agente("GET", rota)
        if rota == "/api/info" and not self._tem_acesso():
            # pública: só diz que é o Giz Livre e qual versão (outra conta, o Giz na Tela antes de achar o arquivo de
            # conexão, uma segunda abertura); dados, pasta e código só para quem já tem acesso
            return self._json({"versao": VERSAO, "app": "giz-livre"})
        if (rota.startswith("/api/") or rota.startswith("/assets/") or rota.startswith("/thumbs/")) and not self._leitura_ok():
            return
        if rota == "/api/agentes":   # painel do interruptor na página (o token de agente nunca vai para a página)
            if not self._escrita_ok():
                return
            cfg = agente_config()
            return self._json({"ligado": bool(cfg), "nivel": cfg["nivel"] if cfg else NIVEL_PADRAO,
                               "niveis": NIVEIS, "registro": ultimas_linhas_registro(),
                               "apresentacao": agente_pergunta_na_apresentacao()})
        if rota == "/api/boards":
            return self._json(listar_quadros())
        if rota.startswith("/api/versoes-ia/"):   # D2: as versões guardadas antes das mudanças da IA
            bid = self._id("/api/versoes-ia/")
            if bid is None:
                return
            return self._json(versoes_ia(bid))
        if rota == "/api/marcadores":   # todos os marcadores, de todos os quadros, e os grupos (P65)
            return self._json(listar_marcadores())
        if rota == "/api/info":
            marcar_contato()
            return self._json({"versao": VERSAO, "dados": str(DADOS), "token": TOKEN, "sistema": sys.platform,
                               "onedrive": em_onedrive(DADOS),
                               "pptx": "powerpoint" if tem_powerpoint() else ("libreoffice" if achar_libreoffice() else None),
                               "aviso": tomar_aviso(), **info_ocr()})
        if rota == "/api/ping":
            return self._json({"ok": True})
        if rota == "/api/prefs":   # cópia dos ajustes da página (ver guardar_prefs)
            return self._json(ler_prefs())
        if rota == "/api/pacote":   # todos os quadros num zip: entrega tudo, então exige o token como uma escrita
            if not self._escrita_ok():
                return
            return self._enviar_pacote()
        if rota == "/api/atualizacao/progresso":   # F8: a barra do Sobre (só a etapa e números)
            return self._json(dict(ATUALIZACAO))
        if rota == "/api/pptx/progresso":   # andamento da conversão (só números; nada do conteúdo)
            c = dict(CONVERSAO)
            if not c:
                return self._json({"ativa": False})
            pasta = c.get("feitos")
            feitos = len(list(pasta.glob("s*.png"))) if isinstance(pasta, Path) and pasta.exists() else None
            return self._json({"ativa": True, "por": c.get("por"), "total": c.get("total", 0), "feitos": feitos,
                               "segundos": int(time.time() - c.get("inicio", time.time()))})
        if rota == "/api/lixeira":
            return self._json(listar_lixeira())
        if rota == "/api/lixeira/pastas":   # pastas inteiras na lixeira (D2 das pastas aninhadas)
            return self._json(grupos_lixeira())
        if rota.startswith("/api/lixeira/"):   # miniatura de um quadro da lixeira
            nome = rota[len("/api/lixeira/"):]
            nome = nome[:-4] if nome.endswith(".png") else ""
            arq = arq_lixeira(nome, ".png") if LIXO_OK.match(nome) else None
            if not arq or not arq.is_file():
                self.send_response(404)
                self.end_headers()
                return
            return self._bytes(arq.read_bytes(), "image/png")
        if rota.startswith("/api/boards/"):
            bid = self._id("/api/boards/")
            if bid is None:
                return
            arq = arq_quadro(bid)
            if not arq.exists():
                return self._json({"erro": "não encontrado"}, 404)
            return self._bytes(arq.read_bytes(), "application/json; charset=utf-8")
        if rota.startswith("/api/pdf-pendente/"):   # V1: o PDF que o agente importou, para a página desenhar
            nome = rota[len("/api/pdf-pendente/"):]
            arq = arquivo_pdf_pendente(nome)
            if not arq or not arq.is_file():
                return self._json({"erro": "PDF do agente não encontrado"}, 404)
            try:
                corpo = ler_com_paciencia(arq)
            except PermissionError:
                return self._json({"erro": "o arquivo do PDF está preso agora (OneDrive ou antivírus)", "preso": True}, 503)
            return self._bytes(corpo, TIPO_PENDENTE[PDF_PENDENTE_OK.match(nome).group(1)])
        if rota.startswith("/assets/"):
            nome = rota[len("/assets/"):]
            arq = dentro_da_pasta(DADOS / "assets", nome) if ASSET_OK.match(nome) else None
            if not arq or not arq.exists():
                self.send_response(404)
                self.end_headers()
                return
            corpo = arq.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", TIPOS[nome.rsplit(".", 1)[1]])
            self.send_header("Content-Length", str(len(corpo)))
            # os mesmos cabeçalhos de proteção das outras respostas (auditoria de 29/10/2026), com o cache longo
            self.CACHE = "max-age=31536000, immutable"
            try:
                self.end_headers()
            finally:
                del self.CACHE
            self.wfile.write(corpo)
            return
        if rota.startswith("/thumbs/"):
            nome = rota[len("/thumbs/"):]
            bid = nome[:-4] if nome.endswith(".png") else ""
            try:
                arq = arq_quadro(bid, ".png")
                vale = miniatura_vale(bid, resumo_quadro(arq_quadro(bid)))
            except (OSError, ValueError):
                vale = False
            if not vale:
                self.send_response(404)
                self.end_headers()
                return
            return self._bytes(arq.read_bytes(), "image/png")
        return super().do_GET()

    def do_HEAD(self):
        if self._host_ok():
            super().do_HEAD()

    def do_PUT(self):
        if not self._host_ok() or not self._canal_ok(self.path.split("?")[0]):
            return
        if self.path.startswith("/api/agente/"):
            return self._json({"erro": "rota"}, 404)
        if not self._escrita_ok():
            return
        rota = self._rota()
        if rota == "/api/agentes":
            corpo = self._corpo()
            if corpo is None:
                return
            try:
                pacote = json.loads(corpo.decode("utf-8"))
                nivel = pacote.get("nivel", NIVEL_PADRAO) if isinstance(pacote, dict) else None
                if not isinstance(pacote.get("ligado"), bool) or type(nivel) is not int or nivel not in NIVEIS:
                    raise ValueError("pedido inválido")
                if "apresentacao" in pacote and not isinstance(pacote["apresentacao"], bool):
                    raise ValueError("pedido inválido")
            except Exception as e:
                return self._json({"erro": str(e)}, 400)
            if "apresentacao" in pacote:
                mudar_pergunta_na_apresentacao(pacote["apresentacao"])
            if pacote["ligado"]:
                agente_ligar(nivel)
            else:
                agente_desligar()
            cfg = agente_config()
            return self._json({"ligado": bool(cfg), "nivel": cfg["nivel"] if cfg else nivel})
        if rota.startswith("/api/thumbs/"):
            bid = self._id("/api/thumbs/")
            if bid is None:
                return
            corpo = self._corpo("thumbs")
            if corpo is None:
                return
            try:
                pedido = json.loads(corpo.decode("utf-8"))
                thumb = pedido.get("thumb") or ""
                if not thumb.startswith("data:image/png;base64,"):
                    raise ValueError("miniatura inválida")
                png = base64.b64decode(thumb.split(",", 1)[1], validate=True)
                revisao = pedido.get("revision")
                with trava(bid):   # conferido sob a trava: um excluir no meio deixaria a miniatura solta
                    if not arq_quadro(bid).exists():
                        return self._json({"erro": "quadro não existe"}, 404)
                    board = json.loads(arq_quadro(bid).read_text(encoding="utf-8"))
                    # a página diz de qual revisão é o desenho: se outra já foi gravada, a miniatura atrasada viraria
                    # a prévia do conteúdo novo (provas da 1.16.2, B3; P63). Sem a revisão (página antiga), como antes
                    if type(revisao) is int and board.get("_rev", 0) != revisao:
                        return self._json({"erro": "miniatura de uma revisão anterior", "revision": board.get("_rev", 0)}, 412)
                    gravar_atomico(arq_quadro(bid, ".png"), marcar_miniatura(png, impressao_conteudo(board)))
            except OSError as e:
                registrar(e)
                return self._json({"erro": "não consegui gravar a miniatura"}, 500)
            except Exception as e:
                return self._json({"erro": str(e)}, 400)
            return self._json({"ok": True})
        if rota.startswith("/api/folder/"):
            # muda só o nome e/ou a pasta do quadro (renomear e mover pela galeria), sem mexer na data de edição nem
            # reenviar o quadro inteiro. Não aumenta a revisão: um quadro aberto em outra janela continua salvando sem
            # "conflito"; o contador _meta faz o salvamento dela manter o nome e a pasta novos (ver o PUT)
            bid = self._id("/api/folder/")
            if bid is None:
                return
            corpo = self._corpo()
            if corpo is None:
                return
            try:
                pacote = json.loads(corpo.decode("utf-8"))
                if not isinstance(pacote, dict):
                    raise ValueError("pedido inválido")
                pasta = caminho_pasta(pacote.get("folder") or "") if "folder" in pacote else None
                titulo = None
                if "title" in pacote:
                    titulo = str(pacote["title"] or "").strip()[:200]
                    if not titulo:
                        raise ValueError("nome vazio")
            except Exception as e:
                return self._json({"erro": str(e)}, 400)
            try:
                board = mudar_nome_ou_pasta(bid, titulo, pasta)
            except FileNotFoundError:
                return self._json({"erro": "não encontrado"}, 404)
            except Exception as e:
                return self._json({"erro": str(e)}, 500)
            return self._json({"ok": True, "folder": board.get("folder", ""), "title": board.get("title", "")})
        if not rota.startswith("/api/boards/"):
            return self._json({"erro": "rota"}, 404)
        bid = self._id("/api/boards/")
        if bid is None:
            return
        corpo = self._corpo("boards")
        if corpo is None:
            return
        try:
            # valida TUDO antes de gravar qualquer coisa
            pacote = json.loads(corpo.decode("utf-8"),
                                parse_constant=lambda c: (_ for _ in ()).throw(ValueError("número inválido: " + c)))
            board = pacote["board"]
            if not isinstance(board, dict) or not isinstance(board.get("items"), list):
                raise ValueError("quadro inválido")
            revision = pacote.get("revision", board.get("_rev", 0))
            if type(revision) is not int or revision < 0:
                raise ValueError("revisão inválida")
            png = None
            thumb = pacote.get("thumb")
            if thumb:
                if not isinstance(thumb, str) or not thumb.startswith("data:image/png;base64,"):
                    raise ValueError("miniatura inválida")
                png = base64.b64decode(thumb.split(",", 1)[1], validate=True)
            board["title"] = str(pacote.get("title") or board.get("title") or "Sem título")[:200]
            pasta = nome_pasta(board.get("folder"))
            if pasta:
                board["folder"] = pasta
            else:
                board.pop("folder", None)
            board["updated"] = int(time.time() * 1000)
            json.dumps(board, ensure_ascii=False, allow_nan=False)  # valida antes de obter a trava
        except Exception as e:
            return self._json({"erro": str(e)}, 400)
        with trava(bid):
            arq = arq_quadro(bid)
            try:
                atual = json.loads(arq.read_text(encoding="utf-8")) if arq.exists() else {}
                if not isinstance(atual, dict):
                    raise ValueError("quadro existente inválido")
            except (OSError, ValueError) as e:
                registrar(e)
                return self._json({"erro": "não foi possível verificar a revisão do quadro existente"}, 500)
            # "criar" vem da galeria, com id novo: um quadro trazido por versões anteriores fica com _rev 0, e a
            # revisão sozinha não separa criar de editar pela primeira vez (provas da 1.16.0, defeito A)
            if pacote.get("criar") is True and arq.exists():
                return self._json({"erro": "já existe um quadro com este id", "revision": atual.get("_rev", 0)}, 412)
            if revision != atual.get("_rev", 0):
                return self._json({"erro": "quadro alterado em outra janela", "revision": atual.get("_rev", 0)}, 412)
            meta = atual.get("_meta", 0)
            if type(meta) is int and meta > (board.get("_meta") if type(board.get("_meta")) is int else 0):
                # renomeado ou movido pela galeria depois que esta janela abriu o quadro: o nome e a pasta novos ficam
                board["title"] = atual.get("title", board["title"])
                if atual.get("folder"):
                    board["folder"] = atual["folder"]
                else:
                    board.pop("folder", None)
                board["_meta"] = meta
            # marcadores: só /api/marcadores muda; o editor manda a cópia que tinha ao abrir, e a do arquivo fica (P65)
            # a versão deles também é a do arquivo: a janela compara com a da última resposta de /api/marcadores
            if arq.exists():
                board["marcadores"] = limpar_marcadores(atual.get("marcadores"))
                board["_mkv"] = versao_marcadores(atual)
            else:
                board["marcadores"] = limpar_marcadores(board.get("marcadores"))
                board.pop("_mkv", None)
            if not board["marcadores"]:
                board.pop("marcadores")
            board["_rev"] = revision + 1
            dados = json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8")
            try:
                gravar_atomico(arq, dados)
            except OSError as e:
                registrar(e)
                return self._json({"erro": "não consegui gravar; o quadro continua como estava"}, 500)
            if png:
                gravar_miniatura(bid, png, board)
        return self._json({"ok": True, "updated": board["updated"], "revision": board["_rev"], "title": board["title"],
                           "folder": board.get("folder", ""), "meta": board.get("_meta", 0), "marcadores": board.get("marcadores", []),
                           "mkv": versao_marcadores(board)})

    def do_POST(self):
        if not self._host_ok() or not self._canal_ok(self.path.split("?")[0]):
            return
        if self.path.startswith("/api/agente/"):
            return self._agente("POST", self._rota())
        if self.path.split("?")[0] == "/api/sessao":
            # a página troca a chave de abertura (que veio no endereço da janela, de uso único) pelo código e por um
            # cookie só desta porta; quem não abriu a janela não tem chave
            if not self._mesma_origem():
                return self._json({"erro": "pedido de outra origem recusado"}, 403)
            corpo = self._corpo() or b"{}"
            try:
                chave = json.loads(corpo.decode("utf-8")).get("k")
            except (ValueError, AttributeError):
                chave = None
            if not (isinstance(chave, str) and usar_chave(chave)):
                return self._json({"erro": "chave de abertura inválida ou já usada: abra o Giz Livre pelo atalho"}, 401)
            corpo = json.dumps({"token": TOKEN}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(corpo)))
            self.send_header("Set-Cookie", f"giz{PORTA}={TOKEN}; Path=/; HttpOnly; SameSite=Strict")
            self.end_headers()
            self.wfile.write(corpo)
            return
        if not self._escrita_ok():
            return
        rota = self._rota()
        if rota == "/api/sessao/conferir":   # a página confere se o código ainda vale (imagem que falhou; provas da 1.16.3, D2)
            return self._json({"ok": True})
        if rota == "/api/chave":   # chave de abertura nova (testes, segunda abertura): só para quem já tem o código
            return self._json({"k": nova_chave()})
        if rota == "/api/abrir-janela":   # o atalho foi aberto de novo nesta conta: outra janela do mesmo programa
            threading.Thread(target=abrir_janela, args=(f"http://127.0.0.1:{PORTA}/",), daemon=True).start()
            return self._json({"ok": True})
        if rota.startswith("/api/versoes-ia/"):   # D2: a galeria volta o quadro a uma versão guardada
            bid = self._id("/api/versoes-ia/")
            if bid is None:
                return
            corpo = self._corpo()
            if corpo is None:
                return
            try:
                pacote = json.loads(corpo.decode("utf-8") or "{}")
                board = voltar_versao_ia(bid, pacote.get("nome") if isinstance(pacote, dict) else None)
            except RecusaAgente as e:
                return self._json({"erro": str(e)}, e.status)
            except FileNotFoundError:
                return self._json({"erro": "versão não encontrada"}, 404)
            except (ValueError, OSError) as e:
                return self._json({"erro": str(e)}, 400)
            return self._json({"ok": True, "title": board.get("title", ""), "revision": board.get("_rev")})
        if rota == "/api/agente-vivo/arquivo":   # F6, parte 5: o PDF que a janela gerou para o agente
            cid = self.path.split("?id=", 1)[1] if "?id=" in self.path else ""
            if not re.fullmatch(r"[0-9a-f]{16}", cid):
                return self._json({"erro": "id inválido"}, 400)
            corpo = self._corpo("pdf")
            if corpo is None:
                return
            with VIVO_COND:
                VIVO_ARQUIVOS[cid] = corpo
                for k in list(VIVO_ARQUIVOS)[:-5]:   # PDFs que ninguém veio buscar
                    VIVO_ARQUIVOS.pop(k, None)
            return self._json({"ok": True})
        if rota in ("/api/agente-vivo/fila", "/api/agente-vivo/resposta"):   # F6, parte 6
            corpo = self._corpo()
            if corpo is None:
                return
            try:
                pacote = json.loads(corpo.decode("utf-8") or "{}")
                janela = pacote.get("janela") if isinstance(pacote, dict) else None
                if not isinstance(janela, str) or not JANELA_OK.match(janela):
                    raise ValueError("janela inválida")
            except ValueError as e:
                return self._json({"erro": str(e)}, 400)
            if rota.endswith("/fila"):
                cfg = agente_config()
                if not cfg or cfg["nivel"] < 2:   # sem agente, a página pergunta de novo só bem depois
                    return self._json({"desligado": True})
                return self._json({"comando": esperar_comando(janela), "perguntar": agente_pergunta_na_apresentacao()})
            cid = pacote.get("id")
            if not isinstance(cid, str) or not re.fullmatch(r"[0-9a-f]{16}", cid):
                return self._json({"erro": "id inválido"}, 400)
            erro = pacote.get("erro")
            responder_comando(cid, {"ok": pacote.get("ok") is True, "revisao": pacote.get("revisao"),
                                    "erro": erro[:300] if isinstance(erro, str) else None})
            return self._json({"ok": True})
        if rota == "/api/ping":
            # {janela, quadro}: o quadro aberto em cada janela, para o agente não gravar num quadro que está na tela
            corpo = self._corpo()
            if corpo is None:
                return
            try:
                pacote = json.loads(corpo.decode("utf-8")) if corpo.strip() else {}
            except ValueError:
                pacote = {}
            if isinstance(pacote, dict) and isinstance(pacote.get("janela"), str) and JANELA_OK.match(pacote["janela"]):
                marcar_aberto(pacote["janela"], pacote.get("quadro"), pacote.get("pendente"))
            if isinstance(pacote, dict) and "prefs" in pacote:
                guardar_prefs(pacote["prefs"])
            falhas = pacote.get("semResposta") if isinstance(pacote, dict) else None
            if isinstance(falhas, int) and not isinstance(falhas, bool) and 0 < falhas < 100000:
                # P67: a página ficou sem resposta e voltou (rede do Windows, ex.: sem portas livres)
                diario(f"a página ficou sem resposta do programa em {falhas} aviso(s) seguidos e voltou a falar")
            return self._json({"ok": True})
        if rota == "/api/atualizacao/cancelar":   # F8: vale até o instalador começar
            if ATUALIZACAO.get("etapa") in ("procurando", "baixando", "conferindo", "preparando"):
                CANCELAR_ATUALIZACAO.set()
                return self._json({"ok": True})
            return self._json({"ok": False, "etapa": ATUALIZACAO.get("etapa")})
        if rota in ("/api/atualizacao/verificar", "/api/atualizacao/instalar"):
            if not TRAVA_ATUALIZACAO.acquire(blocking=False):
                return self._json({"erro": "já há uma verificação de atualização em andamento"}, 429)
            segue_em_segundo_plano = False
            try:
                if rota.endswith("verificar"):
                    return self._json(resposta_publica(info_atualizacao()))
                corpo = self._corpo()
                if corpo is None:
                    return
                try:
                    aqui = json.loads(corpo.decode("utf-8")).get("quadro") if corpo.strip() else None
                except (ValueError, AttributeError):
                    aqui = None
                if quadros_abertos() - {aqui}:
                    return self._json({"erro": "Há um quadro aberto em outra janela do Giz Livre. Volte à galeria nela "
                                               "(ou feche-a) e tente de novo."}, 409)
                # F8: o trabalho segue numa thread e a página acompanha por /api/atualizacao/progresso
                CANCELAR_ATUALIZACAO.clear()
                andamento_atualizacao("procurando")
                threading.Thread(target=self._atualizar_em_segundo_plano, daemon=True).start()
                segue_em_segundo_plano = True
                return self._json({"ok": True, "comecou": True})
            except ValueError as e:
                return self._json({"erro": str(e)}, 400)
            except OSError as e:   # sem internet, GitHub fora do ar ou demora
                registrar(e)
                return self._json({"erro": "Não deu para falar com o GitHub agora. Confira a internet e tente de novo."}, 502)
            finally:
                if not segue_em_segundo_plano:
                    TRAVA_ATUALIZACAO.release()
        if rota == "/api/pacote":
            return self._receber_pacote()
        if rota == "/api/abrir-pasta":
            try:
                DADOS.mkdir(parents=True, exist_ok=True)
                abrir_pasta(DADOS)
            except OSError as e:
                registrar(e)
                return self._json({"erro": "Não consegui abrir a pasta: " + str(DADOS)}, 500)
            return self._json({"ok": True, "pasta": str(DADOS)})
        if rota == "/api/janela-fechou":   # a página avisa ao fechar (pagehide); ver encerrar_se_ninguem_voltou
            corpo = self._corpo() or b"{}"
            try:
                janela = json.loads(corpo.decode("utf-8")).get("janela")
            except (ValueError, AttributeError):
                janela = None
            with TRAVA_GERAL:
                if isinstance(janela, str):
                    ABERTOS.pop(janela, None)
            if AUTO_ENCERRAR:
                threading.Timer(ESPERA_FECHAR, encerrar_se_ninguem_voltou, args=(self.server, time.time())).start()
            return self._json({"ok": True})
        if rota == "/api/sair":
            diario("encerrado: pedido de saída (outra cópia do Giz Livre abrindo, ou a atualização)")
            self._json({"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if rota == "/api/assets":
            corpo = self._corpo("assets")
            if corpo is None:
                return
            try:
                return self._json({"url": guardar_asset(corpo)})
            except Exception as e:
                return self._json({"erro": str(e)}, 400)
        if rota == "/api/pptx/cancelar":
            if CONVERSAO:
                CONVERSAO["cancelada"] = True
            return self._json({"ok": True})
        if rota == "/api/pptx":
            corpo = self._corpo("pptx")
            if corpo is None:
                return
            if not TRAVA_PPTX.acquire(blocking=False):
                return self._json({"erro": "já há uma conversão em andamento; aguarde"}, 429)
            try:
                return self._json(converter_pptx(corpo, self.headers.get("X-Nome-Arquivo", "")))
            except ValueError as e:
                return self._json({"erro": str(e)}, 400)
            except Exception as e:
                registrar(e)
                return self._json({"erro": "O PowerPoint não conseguiu converter o arquivo."}, 500)
            finally:
                TRAVA_PPTX.release()
        if rota == "/api/ocr":
            corpo = self._corpo("ocr")
            if corpo is None:
                return
            if not TRAVA_OCR.acquire(blocking=False):
                return self._json({"erro": "reconhecimento ocupado; tente de novo"}, 429)
            try:
                strokes = json.loads(corpo.decode("utf-8"))["strokes"]
                if (not isinstance(strokes, list) or not strokes or len(strokes) > 2000
                        or sum(len(t) for t in strokes if isinstance(t, list)) > 200_000):
                    raise ValueError("traços demais ou inválidos")
                return self._json({"palavras": reconhecer_escrita(strokes)})
            except ValueError as e:
                return self._json({"erro": str(e)}, 400)
            except Exception as e:
                registrar(e)
                return self._json({"erro": "Reconhecimento de escrita indisponível neste computador. " + INSTALAR_ESCRITA}, 500)
            finally:
                TRAVA_OCR.release()
        if rota == "/api/lixeira/restaurar":
            return self._restaurar()
        if rota == "/api/lixeira/restaurar-pasta":
            return self._restaurar_pasta()
        if rota in ("/api/pasta/mover", "/api/pasta/lixeira"):   # pastas dentro de pastas (01/12/2026)
            corpo = self._corpo()
            if corpo is None:
                return
            try:
                pedido = json.loads(corpo.decode("utf-8"))
                if not isinstance(pedido, dict):
                    raise ValueError("pedido inválido")
                if rota == "/api/pasta/mover":
                    extras = pedido.get("vazias") if isinstance(pedido.get("vazias"), list) else []
                    return self._json({"ok": True, "movidos": mover_pasta(pedido.get("de"), pedido.get("para"), extras)})
                return self._json({"ok": True, **pasta_para_lixeira(pedido.get("caminho"), pedido.get("vazias"),
                                                                    pedido.get("aparencia"))})
            except (ValueError, CaminhoRecusado) as e:
                return self._json({"erro": str(e)}, 400)
            except OSError as e:
                registrar(e)
                return self._json({"erro": "Não consegui mexer na pasta agora; tente de novo."}, 500)
        if rota == "/api/marcadores":   # criar, renomear, mudar de grupo, reordenar e apagar marcadores (P65)
            corpo = self._corpo("marcadores")
            if corpo is None:
                return
            try:
                pedido = json.loads(corpo.decode("utf-8"))
                if not isinstance(pedido, dict):
                    raise ValueError("pedido inválido")
                return self._json(mudar_marcadores(pedido))
            except OSError as e:
                registrar(e)
                return self._json({"erro": "não consegui gravar os marcadores"}, 500)
            except Exception as e:
                return self._json({"erro": str(e)}, 400)
        if rota == "/api/pdf":
            corpo = self._corpo("pdf")
            if corpo is None:
                return
            try:
                pacote = json.loads(corpo.decode("utf-8"))
                if not isinstance(pacote.get("pages"), list) or not 0 < len(pacote["pages"]) <= 500:
                    raise ValueError("páginas inválidas")
                return self._bytes(montar_pdf(pacote["pages"]), "application/pdf")
            except Exception as e:
                return self._json({"erro": str(e)}, 400)
        return self._json({"erro": "rota"}, 404)

    def do_DELETE(self):
        if not self._host_ok() or not self._canal_ok(self.path.split("?")[0]):
            return
        if self.path.startswith("/api/agente/"):   # o agente move para a lixeira por POST .../lixeira; apagar de vez, nunca
            return self._json({"erro": "o agente não apaga quadros de vez; use mover_para_lixeira"}, 405)
        if not self._escrita_ok():
            return
        rota = self._rota()
        if rota.startswith("/api/pdf-pendente/"):
            return self._json({"apagado": apagar_pdf_pendente(rota[len("/api/pdf-pendente/"):])})
        if not self.path.startswith("/api/boards/"):
            return self._json({"erro": "rota"}, 404)
        bid = self._id("/api/boards/")
        if bid is None:
            return
        try:
            nome = mover_para_lixeira(bid)
        except OSError:
            return self._json({"erro": "Não consegui excluir agora; o quadro continua na galeria."}, 500)
        return self._json({"ok": True, "lixeira": nome})

    def _restaurar(self):
        """Devolve um quadro da lixeira para a galeria. Se o id já estiver em uso, ganha um id novo."""
        corpo = self._corpo()
        if corpo is None:
            return
        try:
            pacote = json.loads(corpo.decode("utf-8"))
            nome = pacote.get("nome") if isinstance(pacote, dict) else None
            m = LIXO_OK.match(nome) if isinstance(nome, str) else None
            if not m:
                raise ValueError("nome inválido")
        except Exception as e:
            return self._json({"erro": str(e)}, 400)
        try:
            novo = restaurar_da_lixeira(nome)
        except FileNotFoundError:
            return self._json({"erro": "não está na lixeira"}, 404)
        except OSError:
            return self._json({"erro": "Não consegui restaurar agora; o quadro continua na lixeira. Tente de novo."}, 500)
        return self._json({"ok": True, "id": novo, "renomeado": novo != m.group(1)})

    def _restaurar_pasta(self):
        """D2 das pastas aninhadas: devolve a pasta inteira (os quadros dela que ainda estão na lixeira, as pastas
        vazias, a cor e o ícone) ao mesmo caminho. Se esse caminho voltou a existir nesse meio-tempo, responde 409
        com "existe" e só junta com "juntar": true (a galeria confirma, como no D4)."""
        corpo = self._corpo()
        if corpo is None:
            return
        try:
            pacote = json.loads(corpo.decode("utf-8"))
            if not isinstance(pacote, dict):
                raise ValueError("pedido inválido")
            arq = arq_grupo_lixeira(pacote.get("grupo"))
            g = next((x for x in grupos_lixeira() if x["grupo"] == arq.stem), None)
        except Exception as e:
            return self._json({"erro": str(e)}, 400)
        if g is None:
            return self._json({"erro": "essa pasta não está mais na lixeira"}, 404)
        existe = any(pasta_dentro(b.get("folder", ""), g["caminho"]) for b in listar_quadros())
        if (existe or pacote.get("existe_na_galeria")) and pacote.get("juntar") is not True:
            return self._json({"erro": "já existe uma pasta nesse caminho", "existe": True, "caminho": g["caminho"]}, 409)
        voltaram, falharam = [], 0
        for nome in g["nomes"]:
            try:
                voltaram.append(restaurar_da_lixeira(nome))
            except FileNotFoundError:
                continue
            except OSError:
                falharam += 1
        if not falharam:
            esquecer_grupo_lixeira(g["grupo"])
        return self._json({"ok": not falharam, "caminho": g["caminho"], "quadros": voltaram, "falharam": falharam,
                           "vazias": g["vazias"], "aparencia": g["aparencia"]})


def restaurar_da_lixeira(nome: str) -> str:
    """Devolve um quadro da lixeira para a galeria (com a pasta que ele tinha). Se o id já estiver em uso, ganha um id
    novo. FileNotFoundError se ele já não está lá; OSError se o disco recusou (o quadro continua na lixeira)."""
    m = LIXO_OK.match(nome)
    if not m:
        raise FileNotFoundError(nome)
    # Só um pedido pode consumir esta origem da lixeira; o segundo recebe um erro recuperável.
    with trava("lixeira:" + nome):
        origem = arq_lixeira(nome)
        if origem.resolve().parent != LIXEIRA.resolve() or not origem.is_file():
            raise FileNotFoundError(nome)
        bid = m.group(1)

        def candidatos():   # o id de antes; se ocupado, o mesmo com um sufixo sorteado
            if ID_OK.match(bid):   # um "con_..." posto à mão na lixeira volta como "con-xxxx"
                yield bid
            while True:
                yield f"{bid[:55]}-{secrets.token_hex(4)}"

        with id_publicavel(candidatos()) as novo:
            # o quadro vai primeiro, numa troca dentro do mesmo disco (ou foi, ou ficou na lixeira com a miniatura);
            # a miniatura vai depois e, se não for, sai. Antes ela ia primeiro e, se o quadro não fosse e a volta
            # dela também falhasse, ficava solta na galeria ocupando o id (auditoria da rc.5)
            try:
                os.replace(origem, arq_quadro(novo))
            except OSError as e:
                registrar(e)
                raise
            mover_miniatura(arq_lixeira(nome, ".png"), arq_quadro(novo, ".png"))
        return novo


# ---------------- agentes de IA (servidor MCP em mcp/giz_livre_mcp.py) ----------------
# Canal separado do da página: rotas /api/agente/*, token próprio (X-Agente) guardado em <dados>/.agente/token, que
# só existe com o interruptor ligado. Outra conta do Windows não lê a pasta de dados, então não usa este canal.
# O agente só acrescenta conteúdo: nenhuma rota daqui exclui quadro nem move para a lixeira.
# o nível 4 (controle ao vivo do quadro aberto) volta quando existir; um 4 gravado antes vale como o 3
# F6 (30/11/2026): nível 4, decisão D1 do professor: editar, apagar e trabalhar no quadro aberto
NIVEIS = {1: "Só ler", 2: "Criar quadros novos", 3: "Editar quadros fechados",
          4: "Editar, apagar e trabalhar no quadro aberto"}
NIVEL_PADRAO = 2
VALIDADE_ABERTO = 90                 # s: a página manda /api/ping a cada 30 s com o quadro aberto
ABERTOS: dict[str, tuple] = {}       # janela -> (id do quadro aberto ou None, instante do último ping)
CONTATO_JANELA = time.time()         # último /api/info ou /api/ping de alguma janela
AUTO_ENCERRAR = False                # aberto com janela: fecha sozinho quando a última janela fecha
ESPERA_FECHAR = 10                   # s: um recarregar da página não é confundido com fechar


def encerrar_se_ninguem_voltou(srv, marco: float) -> bool:
    # depois de uma janela avisar que fechou: se nenhuma janela falou com o servidor desde então e não há outra
    # aberta, o programa se encerra (os salvamentos de emergência da página já chegaram nesses segundos)
    agora = time.time()
    with TRAVA_GERAL:
        outras = any(agora - t <= VALIDADE_ABERTO for _, t in ABERTOS.values())
    if CONTATO_JANELA > marco or outras:
        return False
    diario(f"encerrado: a última janela avisou que fechou e nenhuma voltou em {ESPERA_FECHAR} s")
    threading.Thread(target=srv.shutdown, daemon=True).start()
    return True
JANELA_OK = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
COR_OK = re.compile(r"^#[0-9a-fA-F]{6}$")
TRAVA_AGENTE = threading.Lock()
FONTES = ["Segoe UI", "Arial", "Calibri", "Cambria", "Georgia", "Times New Roman", "Verdana", "Consolas", "Segoe Script",
          "Segoe Print", "Ink Free", "Lucida Handwriting", "Comic Sans MS"]          # as do editor (menu Fonte)
CORES_NOTA = ["#fff7a8", "#ffd3a6", "#ffc8dd", "#d9c9ff", "#c4e3ff", "#c9f2c7"]          # NOTE_COLORS do editor
ALINHAMENTOS = {"esquerda": None, "centro": "center", "direita": "right", "justificado": "justify"}
FORMATOS = {"a4": (794, 1123), "a4l": (1123, 794), "a3l": (1587, 1123), "s169": (1280, 720), "s43": (1024, 768)}
GEOMETRIAS = ("line", "arrow", "rect", "ellipse", "triangle")
MARGEM = 48                          # margem da página para o "fluxo de caderno"
MAX_PAGINAS = 500                    # o mesmo limite da importação de .lousa
# imagem de reserva da forma da biblioteca: o editor desenha pelo `lib` e troca esta reserva ao abrir o quadro
SRC_RESERVA = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E"
_INDICE: dict = {}


class RecusaAgente(Exception):
    """Pedido do agente recusado com uma mensagem para ele (e o status HTTP)."""
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


def indice() -> dict:
    """app/shapes-index.json (formas, folhas, modelos de função), gerado por scripts/indice_formas.mjs."""
    if not _INDICE:
        with open(APP / "shapes-index.json", encoding="utf-8") as f:
            dados = json.load(f)
        dados["por_id"] = {x["id"]: x for x in dados["formas"]}
        dados["modelo_por_id"] = {m["id"]: m for m in dados["modelos"]}
        dados["folha_ids"] = {x["id"] for x in dados["folhas"]}
        _INDICE.update(dados)
    return _INDICE


def pasta_agente() -> Path:
    return DADOS / ".agente"


def agente_config() -> dict | None:
    """{'nivel', 'token'} com o interruptor ligado; None desligado. Lido do disco a cada pedido: desligar vale na hora."""
    p = pasta_agente()
    try:
        nivel = int((p / "ligado").read_text(encoding="utf-8").strip())
        token = (p / "token").read_text(encoding="utf-8").strip()
    except (OSError, ValueError):
        return None
    if nivel not in NIVEIS or not re.fullmatch(r"[0-9a-f]{64}", token):
        return None
    return {"nivel": nivel, "token": token}


# D4 do F6 (30/11/2026): na apresentação, o agente é recusado; com este ajuste (desligado de fábrica), a janela pergunta
def agente_pergunta_na_apresentacao() -> bool:
    return (pasta_agente() / "apresentacao").is_file()


def mudar_pergunta_na_apresentacao(ligada: bool) -> None:
    arq = pasta_agente() / "apresentacao"
    if ligada:
        pasta_agente().mkdir(exist_ok=True)
        gravar_atomico(arq, b"perguntar")
    else:
        arq.unlink(missing_ok=True)


def agente_ligar(nivel: int) -> None:
    with TRAVA_AGENTE:
        p = pasta_agente()
        p.mkdir(exist_ok=True)
        if not agente_config():   # token novo só ao ligar; mudar o nível mantém o token
            gravar_atomico(p / "token", secrets.token_hex(32).encode("ascii"))
        gravar_atomico(p / "ligado", str(nivel).encode("ascii"))
    registrar_agente("interruptor", f"ligado, nível {nivel}")


def agente_desligar() -> None:
    with TRAVA_AGENTE:
        for nome in ("token", "ligado"):   # o token sai primeiro: desligado, ele deixa de valer na hora
            try:
                (pasta_agente() / nome).unlink()
            except FileNotFoundError:
                pass
    registrar_agente("interruptor", "desligado")


def registrar_agente(acao: str, quadro: str = "") -> None:
    """Uma linha por ação em <dados>/.agente/registro.log: data, ação e quadro (nunca o conteúdo)."""
    try:
        p = pasta_agente()
        p.mkdir(exist_ok=True)
        log = p / "registro.log"
        if log.exists() and log.stat().st_size > 1024 * 1024:
            os.replace(log, p / "registro.log.1")
        with TRAVA_AGENTE, open(log, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')}\t{acao}\t{quadro}\n")
    except OSError as e:
        registrar(e)


def ultimas_linhas_registro(n: int = 30) -> list:
    try:
        linhas = (pasta_agente() / "registro.log").read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    return linhas[-n:][::-1]


def marcar_contato() -> None:
    global CONTATO_JANELA
    CONTATO_JANELA = time.time()


TRABALHO_NA_TELA = False              # o último sinal das janelas tinha quadro aberto ou edição não salva


def marcar_aberto(janela: str, quadro, pendente=False) -> None:
    global TRABALHO_NA_TELA
    agora = time.time()
    marcar_contato()
    TRABALHO_NA_TELA = bool(pendente is True or (isinstance(quadro, str) and ID_OK.match(quadro)))
    with TRAVA_GERAL:
        ABERTOS[janela] = (quadro if isinstance(quadro, str) and ID_OK.match(quadro) else None, agora)
        for k in [k for k, (_, t) in ABERTOS.items() if agora - t > VALIDADE_ABERTO]:
            ABERTOS.pop(k, None)


def quadros_abertos() -> set:
    agora = time.time()
    with TRAVA_GERAL:
        return {q for q, t in ABERTOS.values() if q and agora - t <= VALIDADE_ABERTO}


def texto_limpo(valor, maximo: int, campo: str, linhas: bool = True) -> str:
    """Texto do agente: sem caracteres de controle (salvo quebra de linha, se `linhas`), com limite de tamanho."""
    if not isinstance(valor, str):
        raise RecusaAgente(f"{campo}: esperado um texto")
    if len(valor) > maximo:
        raise RecusaAgente(f"{campo}: no máximo {maximo} caracteres (veio {len(valor)})")
    valor = valor.replace("\r\n", "\n").replace("\t", "    ")
    return "".join(c for c in valor if c.isprintable() or (linhas and c == "\n"))


def num_agente(spec: dict, campo: str, minimo: float, maximo: float, padrao=None):
    v = spec.get(campo)
    if v is None:
        if padrao is None:
            raise RecusaAgente(f"{campo}: obrigatório")
        return padrao
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise RecusaAgente(f"{campo}: esperado um número")
    if not minimo <= v <= maximo:
        raise RecusaAgente(f"{campo}: entre {minimo:g} e {maximo:g} (veio {v:g})")
    return float(v)


def cor_agente(spec: dict, campo: str = "cor", padrao: str = "#000000") -> str:
    v = spec.get(campo)
    if v is None:
        return padrao
    if not isinstance(v, str) or not COR_OK.match(v):
        raise RecusaAgente(f"{campo}: use o formato #rrggbb (ex.: #e81224)")
    return v.lower()


def clarear(cor: str) -> str:
    """Preenchimento das formas geométricas: a mesma conta do editor (lighten)."""
    return "#" + "".join(f"{round(int(cor[i:i + 2], 16) * 0.25 + 255 * 0.75):02x}" for i in (1, 3, 5))


def altura_texto(texto: str, tamanho: float, largura: float) -> float:
    """Estimativa sem medir a fonte (o editor mede de verdade ao desenhar): ~0,52 do tamanho por caractere."""
    por_linha = max(1, int(largura / (tamanho * 0.52)))
    linhas = sum(max(1, math.ceil(len(p) / por_linha)) for p in texto.split("\n"))
    return linhas * tamanho * 1.3


def caixa(it: dict) -> tuple:
    """(x, y, w, h) aproximado de um item, para achar o fim do conteúdo da página e deslocar páginas."""
    t = it.get("type")
    if t == "stroke":
        p = it.get("pts") or []
        xs, ys = [numero(v) for v in p[0::3]], [numero(v) for v in p[1::3]]
        if not xs:
            return (0, 0, 0, 0)
        return (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))
    if t == "shape":
        if it.get("kind") == "polygon":
            p = it.get("pts") or []
            xs, ys = [numero(v) for v in p[0::2]] or [0], [numero(v) for v in p[1::2]] or [0]
        else:
            xs = [numero(it.get("x1")), numero(it.get("x2"))]
            ys = [numero(it.get("y1")), numero(it.get("y2"))]
        return (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))
    x, y, w = numero(it.get("x")), numero(it.get("y")), numero(it.get("w"))
    if t == "text":
        tam = numero(it.get("size")) or 28
        return (x, y, w, altura_texto(str(it.get("text") or ""), tam, max(w, tam)))
    return (x, y, w, numero(it.get("h")))


def deslocar_y(it: dict, dy: float) -> dict:
    """Cópia do item descida `dy` (os itens são imutáveis também aqui)."""
    n = dict(it)
    if it.get("type") == "stroke":
        n["pts"] = [v + dy if i % 3 == 1 else v for i, v in enumerate(it.get("pts") or [])]
    elif it.get("type") == "shape" and it.get("kind") == "polygon":
        n["pts"] = [v + dy if i % 2 == 1 else v for i, v in enumerate(it.get("pts") or [])]
    elif it.get("type") == "shape":
        n["y1"], n["y2"] = numero(it.get("y1")) + dy, numero(it.get("y2")) + dy
    else:
        n["y"] = numero(it.get("y")) + dy
    return n


def tem_paginas(board: dict) -> bool:
    return isinstance(board.get("layout"), dict) and board["layout"].get("mode") == "pages"


def retangulo_pagina(L: dict, i: int) -> tuple:
    return (0.0, i * (numero(L.get("h")) + numero(L.get("gap"))), numero(L.get("w")), numero(L.get("h")))


def pagina_de(L: dict, it: dict) -> int:
    x, y, w, h = caixa(it)
    passo = numero(L.get("h")) + numero(L.get("gap"))
    n = max(1, int(numero(L.get("count")) or 1))
    return max(0, min(n - 1, math.floor((y + h / 2 + numero(L.get("gap")) / 2) / passo))) if passo > 0 else 0


def posicionar(board: dict, spec: dict, w: float, h: float) -> tuple:
    """Onde o item entra: (x, y, aviso). `pagina` (1, 2...) torna x e y relativos à página; sem x/y, o item entra
    abaixo do último item da página (ou do quadro infinito), na margem esquerda."""
    paginas = tem_paginas(board)
    L = board.get("layout") or {}
    n = max(1, int(numero(L.get("count")) or 1)) if paginas else 0
    pg = spec.get("pagina")
    if pg is not None:
        if not paginas:
            raise RecusaAgente("pagina: este quadro é infinito (não tem páginas); use só x e y")
        if isinstance(pg, bool) or not isinstance(pg, int) or not 1 <= pg <= n:
            raise RecusaAgente(f"pagina: página inexistente (o quadro tem {n})")
    tem_x, tem_y = spec.get("x") is not None, spec.get("y") is not None
    x = num_agente(spec, "x", -1e6, 1e6, 0.0)
    y = num_agente(spec, "y", -1e6, 1e6, 0.0)
    itens = [i for i in board.get("items", []) if isinstance(i, dict)]
    if paginas:
        if pg is None and not (tem_x and tem_y):   # fluxo: última página que tem conteúdo
            com = [pagina_de(L, i) for i in itens]
            pg = (max(com) if com else 0) + 1
        if pg is not None:
            rx, ry, rw, rh = retangulo_pagina(L, pg - 1)
            if not (tem_x and tem_y):
                nesta = [caixa(i) for i in itens if pagina_de(L, i) == pg - 1]
                fim = max((c[1] + c[3] for c in nesta), default=ry + MARGEM - 16)
                y = (y if tem_y else fim + 16 - ry)
                x = x if tem_x else MARGEM
            aviso = None
            if y + h > rh - MARGEM and not tem_y and y > MARGEM and h <= rh - 2 * MARGEM:
                # no fluxo de caderno, o item que não cabe vai para o alto da página seguinte (criada se faltar)
                if pg >= n and n >= MAX_PAGINAS:
                    return rx + x, ry + y, f"o item passou do fim da página e o quadro já tem {MAX_PAGINAS} páginas"
                if pg >= n:
                    board["layout"] = {**L, "count": n + 1}
                aviso = f"não cabia na página {pg}; foi para o alto da página {pg + 1}" + \
                        (" (criada agora)" if pg >= n else "")
                rx, ry, rw, rh = retangulo_pagina(L, pg)
                y = MARGEM
            elif ry + y + h > ry + rh:
                aviso = "o item passou do fim da página; use adicionar_pagina e a página seguinte"
            return rx + x, ry + y, aviso
        return x, y, None
    if not (tem_x and tem_y):
        caixas = [caixa(i) for i in itens]
        fim = max((c[1] + c[3] for c in caixas), default=MARGEM - 16)
        x = x if tem_x else min((c[0] for c in caixas), default=MARGEM)
        y = y if tem_y else fim + 16
    return x, y, None


def largura_util(board: dict) -> float:
    L = board.get("layout") or {}
    return max(100.0, numero(L.get("w")) - 2 * MARGEM) if tem_paginas(board) else 800.0


NOTA_LARG = (120.0, 600.0)          # px: faixa de largura da nota do agente
NOTA_PROP = (0.75, 2.0)             # altura / largura: nota larga e baixa deixa a letra minúscula
NOTA_LETRA_MIN = 16                 # px: menor letra aceitável na nota (o editor ajusta a letra ao tamanho da nota)


def letra_nota(texto: str, w: float, h: float) -> int:
    """Estimativa do tamanho de letra que o editor escolhe (noteFontSizeRaw em render.js), sem medir a fonte."""
    pad, tam = w * 0.08, round(w / 7)
    while tam > 8:
        por_linha = max(1, int((w - 2 * pad) / (tam * 0.55)))
        linhas = sum(max(1, math.ceil(len(p) / por_linha)) for p in texto.split("\n"))
        if linhas * tam * 1.25 <= h - 2 * pad:
            break
        tam -= 1
    return tam


def medida_nota(texto: str, w: float, h: float) -> tuple:
    """Largura e altura da nota dentro de uma proporção que dá letra legível; cresce se o texto não couber.
    Devolve (w, h, aviso ou None)."""
    w0, h0 = w, h
    w = min(max(w, NOTA_LARG[0]), NOTA_LARG[1])
    h = min(max(h, w * NOTA_PROP[0]), w * NOTA_PROP[1])
    while letra_nota(texto, w, h) < NOTA_LETRA_MIN and (h < w * NOTA_PROP[1] or w < NOTA_LARG[1]):
        if h < w * NOTA_PROP[1]:
            h = min(h * 1.15, w * NOTA_PROP[1])
        else:
            w = min(w * 1.15, NOTA_LARG[1])
    w, h = round(w), round(h)
    if (w, h) == (round(w0), round(h0)):
        return w, h, None
    return w, h, (f"nota ajustada para {w}x{h} px (largura de {NOTA_LARG[0]:g} a {NOTA_LARG[1]:g}, altura de "
                  f"{NOTA_PROP[0]:g} a {NOTA_PROP[1]:g} vezes a largura) para a letra ficar legível; texto longo cabe "
                  f"melhor em escrever_texto")


def novo_id_item() -> str:
    return "ag" + secrets.token_hex(5)


def item_do_agente(board: dict, spec: dict) -> tuple:
    """Monta e valida um item a partir do pedido do agente. Devolve (item, aviso)."""
    tipo = spec.get("tipo")
    if tipo == "texto":
        texto = texto_limpo(spec.get("texto"), 5000, "texto")
        if not texto.strip():
            raise RecusaAgente("texto: vazio")
        tam = num_agente(spec, "tamanho", 8, 200, 28.0)
        larg = num_agente(spec, "largura", 20, 20000, largura_util(board))
        x, y, aviso = posicionar(board, spec, larg, altura_texto(texto, tam, larg))
        it = {"id": novo_id_item(), "type": "text", "x": x, "y": y, "w": larg, "text": texto,
              "color": cor_agente(spec), "size": tam}
        fonte = spec.get("fonte")
        if fonte is not None:
            if fonte not in FONTES:
                raise RecusaAgente("fonte: escolha uma destas: " + ", ".join(FONTES))
            if fonte != "Segoe UI":
                it["font"] = fonte
        al = spec.get("alinhamento")
        if al is not None:
            if al not in ALINHAMENTOS:
                raise RecusaAgente("alinhamento: esquerda, centro, direita ou justificado")
            if ALINHAMENTOS[al]:
                it["al"] = ALINHAMENTOS[al]
        if spec.get("negrito") is True:
            it["b"] = True
        if spec.get("italico") is True:
            it["i"] = True
        return it, aviso
    if tipo == "nota":
        texto = texto_limpo(spec.get("texto"), 2000, "texto")
        cor = cor_agente(spec, padrao=CORES_NOTA[0])
        if cor not in CORES_NOTA:
            raise RecusaAgente("cor: as notas usam " + ", ".join(CORES_NOTA))
        w = num_agente(spec, "largura", 80, 1200, 220.0)
        h = num_agente(spec, "altura", 80, 1200, w)
        w, h, ajuste = medida_nota(texto, w, h)
        x, y, aviso = posicionar(board, spec, w, h)
        return {"id": novo_id_item(), "type": "note", "x": x, "y": y, "w": w, "h": h, "text": texto,
                "color": cor}, aviso or ajuste
    if tipo == "geometria":
        kind = spec.get("forma")
        if kind not in GEOMETRIAS:
            raise RecusaAgente("tipo: " + ", ".join(GEOMETRIAS))
        linha = kind in ("line", "arrow")
        lim = 20000
        w = num_agente(spec, "w", -lim if linha else 1, lim)
        h = num_agente(spec, "h", -lim if linha else 1, lim)
        if linha and w == 0 and h == 0:
            raise RecusaAgente("w e h: a linha precisa de comprimento")
        if spec.get("x") is None or spec.get("y") is None:
            raise RecusaAgente("x e y: obrigatórios para formas geométricas")
        x, y, aviso = posicionar(board, spec, abs(w), abs(h))
        cor = cor_agente(spec)
        it = {"id": novo_id_item(), "type": "shape", "kind": kind, "x1": x, "y1": y, "x2": x + w, "y2": y + h,
              "color": cor, "width": num_agente(spec, "espessura", 0.5, 40, 3.0)}
        preenche = spec.get("preenchimento")
        if preenche not in (None, False) and not linha:
            it["fill"] = clarear(cor) if preenche is True else cor_agente(spec, "preenchimento")
        if spec.get("tracejado") is True:
            it["dash"] = True
        if kind == "arrow" and spec.get("seta_dupla") is True:
            it["both"] = True
        return it, aviso
    if tipo == "forma":
        forma = indice()["por_id"].get(spec.get("forma"))
        if not forma:
            raise RecusaAgente("forma: id inexistente; procure com listar_formas")
        esc = num_agente(spec, "escala", 0.1, 10, 1.0)
        w, h = forma["w"] * esc, forma["h"] * esc
        x, y, aviso = posicionar(board, spec, w, h)
        return {"id": novo_id_item(), "type": "image", "src": SRC_RESERVA, "x": x, "y": y, "w": w, "h": h,
                "lib": forma["id"], "tint": cor_agente(spec)}, aviso
    if tipo == "latex":
        latex = texto_limpo(spec.get("latex"), 2000, "latex")
        if not latex.strip():
            raise RecusaAgente("latex: vazio")
        tam = num_agente(spec, "tamanho", 8, 200, 40.0)
        # estimativa (o editor mede a imagem real ao abrir e desce o que vem depois): fração e somatório são mais altos
        alto = any(c in latex for c in (r"\frac", r"\dfrac", r"\sum", r"\int", r"\begin", r"\sqrt"))
        w, h = min(len(latex) * tam * 0.45 + 20, 1200), tam * (2.8 if alto else 1.6)
        x, y, aviso = posicionar(board, spec, w, h)
        return {"id": novo_id_item(), "type": "pendente", "gera": "latex", "latex": latex, "x": x, "y": y,
                "w": w, "h": h, "size": tam, "color": cor_agente(spec)}, aviso
    if tipo == "grafico":
        return grafico_do_agente(board, spec)
    if tipo in ("tabela", "seta", "traco", "numero", "imagem"):   # F6, parte 3
        return itens_novos_do_agente(board, spec, tipo)
    raise RecusaAgente("tipo de item desconhecido")


TAM_CARIMBO = {"P": 32, "M": 46, "G": 66, "GG": 92}   # o mesmo de app/js/carimbo.js
FORMAS_CARIMBO = ("circulo", "quadrado", "losango", "nenhum")


def borda_na_direcao(caixa_it: tuple, de: tuple, para: tuple) -> tuple:
    """Onde a reta de `de` (o centro da caixa) para `para` sai da caixa (x, y, w, h)."""
    x, y, w, h = caixa_it
    cx, cy = de
    dx, dy = para[0] - cx, para[1] - cy
    if not dx and not dy:
        return de
    tx = abs((w / 2) / dx) if dx else math.inf   # quanto da reta cabe até a borda vertical e até a horizontal
    ty = abs((h / 2) / dy) if dy else math.inf
    t = min(tx, ty)
    return cx + dx * t, cy + dy * t


def itens_novos_do_agente(board: dict, spec: dict, tipo: str) -> tuple:
    """F6, parte 3: tabela (vira retângulo, linhas e textos, agrupados), seta ligando dois itens, traço livre, carimbo
    de número (o mesmo dos Números, F1, com a regra do D13) e imagem já guardada na pasta de imagens."""
    cor = cor_agente(spec)
    if tipo == "tabela":
        linhas = spec.get("linhas")
        if not isinstance(linhas, list) or not 1 <= len(linhas) <= 30 or not all(isinstance(l, list) and 1 <= len(l) <= 12 for l in linhas):
            raise RecusaAgente("linhas: lista de 1 a 30 linhas, cada uma com 1 a 12 células (textos)")
        cels = [[texto_limpo(c if c is not None else "", 300, "célula") for c in l] for l in linhas]
        nl, nc = len(cels), max(len(l) for l in cels)
        tam = num_agente(spec, "tamanho", 8, 80, 20.0)
        larg = num_agente(spec, "largura", 60, 20000, min(largura_util(board), 160.0 * nc))
        alt_l = num_agente(spec, "altura_linha", tam * 1.4, 400, max(44.0, tam * 2))
        x, y, aviso = posicionar(board, spec, larg, alt_l * nl)
        cw, grp, esp = larg / nc, novo_id_item(), num_agente(spec, "espessura", 0.5, 10, 1.5)
        forma = lambda x1, y1, x2, y2, kind="line": {"id": novo_id_item(), "type": "shape", "kind": kind, "x1": x1, "y1": y1,
                                                       "x2": x2, "y2": y2, "color": cor, "width": esp, "grp": grp}
        itens = [forma(x, y, x + larg, y + alt_l * nl, "rect")]
        itens += [forma(x, y + alt_l * i, x + larg, y + alt_l * i) for i in range(1, nl)]
        itens += [forma(x + cw * j, y, x + cw * j, y + alt_l * nl) for j in range(1, nc)]
        cab = spec.get("cabecalho") is True
        for i, l in enumerate(cels):
            for j, t in enumerate(l):
                if not t.strip():
                    continue
                it = {"id": novo_id_item(), "type": "text", "x": x + cw * j + 6, "y": y + alt_l * i + (alt_l - tam * 1.3) / 2,
                      "w": cw - 12, "text": t, "color": cor, "size": tam, "grp": grp}
                if cab and i == 0:
                    it["b"] = True
                itens.append(it)
        return itens, aviso
    if tipo == "seta":
        por_id = {i.get("id"): i for i in board["items"] if isinstance(i, dict)}
        a, b = por_id.get(spec.get("de")), por_id.get(spec.get("para"))
        if not a or not b or a is b:
            raise RecusaAgente("de e para: os ids de dois itens diferentes deste quadro (de ler_quadro)", 404 if (a is None or b is None) else 400)
        ca, cb = caixa(a), caixa(b)
        ma, mb = (ca[0] + ca[2] / 2, ca[1] + ca[3] / 2), (cb[0] + cb[2] / 2, cb[1] + cb[3] / 2)
        folga = 6
        p1, p2 = borda_na_direcao(ca, ma, mb), borda_na_direcao(cb, mb, ma)
        d = math.hypot(p2[0] - p1[0], p2[1] - p1[1]) or 1
        ux, uy = (p2[0] - p1[0]) / d, (p2[1] - p1[1]) / d
        it = {"id": novo_id_item(), "type": "shape", "kind": "arrow", "x1": p1[0] + ux * folga, "y1": p1[1] + uy * folga,
              "x2": p2[0] - ux * folga, "y2": p2[1] - uy * folga, "color": cor, "width": num_agente(spec, "espessura", 0.5, 40, 3.0)}
        if spec.get("seta_dupla") is True:
            it["both"] = True
        return it, None
    if tipo == "traco":
        pts = spec.get("pontos")
        if not isinstance(pts, list) or not 2 <= len(pts) <= 5000 or not all(isinstance(q, list) and len(q) == 2 for q in pts):
            raise RecusaAgente("pontos: lista de 2 a 5000 pontos [x, y]")
        ox, oy = origem_pagina(board, spec)
        flat = []
        for q in pts:
            flat += [num_agente({"v": q[0]}, "v", -100000, 100000) + ox, num_agente({"v": q[1]}, "v", -100000, 1000000) + oy, 0.5]
        return {"id": novo_id_item(), "type": "stroke", "tool": "pen", "color": cor,
                "width": num_agente(spec, "espessura", 0.5, 60, 4.0), "pts": flat}, None
    if tipo == "numero":
        tam = spec.get("tamanho", "M")
        if tam not in TAM_CARIMBO:
            raise RecusaAgente("tamanho: P, M, G ou GG")
        formato = spec.get("formato", "circulo")
        if formato not in FORMAS_CARIMBO:
            raise RecusaAgente("formato: " + ", ".join(FORMAS_CARIMBO))
        letras = spec.get("letras") is True
        L = TAM_CARIMBO[tam]
        if spec.get("x") is not None and spec.get("y") is not None:   # x e y: o centro do número
            ox, oy = origem_pagina(board, spec)
            cx, cy = num_agente(spec, "x", -100000, 100000) + ox, num_agente(spec, "y", -100000, 1000000) + oy
            x, y, aviso = cx - L / 2, cy - L / 2, None
        else:
            x, y, aviso = posicionar(board, spec, L, L)
        if spec.get("n") is not None:
            n = int(num_agente(spec, "n", 1, 99999))
        else:   # a regra do D13: o maior da sequência na página mais 1
            Lp = board.get("layout") if tem_paginas(board) else None
            pg = pagina_de(Lp, {"type": "image", "x": x, "y": y, "w": L, "h": L}) if Lp else None
            n = 1 + max([int(numero((i.get("carimbo") or {}).get("n"))) for i in board["items"] if isinstance(i, dict)
                         and isinstance(i.get("carimbo"), dict) and bool(i["carimbo"].get("letras")) == letras
                         and (pg is None or pagina_de(Lp, i) == pg)] or [0])
        carimbo = {"n": n, "letras": letras, "forma": formato, "preenchido": spec.get("preenchido") is not False,
                   "tam": tam, "cor": cor_agente(spec, padrao="#c50f1f")}
        return {"id": novo_id_item(), "type": "pendente", "gera": "numero", "carimbo": carimbo,
                "x": x, "y": y, "w": L, "h": L}, aviso
    # imagem: já guardada na pasta de imagens (o conector manda o arquivo antes, pela rota imagem)
    src = spec.get("src")
    if not isinstance(src, str) or not MINI_OK.match(src):
        raise RecusaAgente("src: o endereço /assets/... que a rota imagem devolveu (no conector: caminho do arquivo)")
    arq = dentro_da_pasta(DADOS / "assets", src.rsplit("/", 1)[1])
    if not arq.is_file():
        raise RecusaAgente("src: essa imagem não está na pasta de imagens", 404)
    dim = dimensoes_imagem(arq.read_bytes()[:256 * 1024]) or (800, 600)
    w = num_agente(spec, "largura", 8, 20000, float(min(dim[0], largura_util(board))))
    h = w * dim[1] / dim[0]
    x, y, aviso = posicionar(board, spec, w, h)
    return {"id": novo_id_item(), "type": "image", "src": src, "x": x, "y": y, "w": w, "h": h}, aviso


def grafico_do_agente(board: dict, spec: dict) -> tuple:
    """Gráfico pendente: o editor compila a função com o mesmo compilador seguro da janela Plotar ao abrir o quadro."""
    funcao, modelo = spec.get("funcao"), spec.get("modelo")
    if (funcao is None) == (modelo is None):
        raise RecusaAgente("informe funcao (ex.: x^2 - 4) ou modelo (veja listar_modelos), não os dois")
    it = {"id": novo_id_item(), "type": "pendente", "gera": "plot"}
    faixa_padrao = (-5.0, 5.0)
    if funcao is not None:
        funcao = texto_limpo(funcao, 200, "funcao", linhas=False).strip()
        if not funcao or not re.fullmatch(r"[0-9A-Za-zÀ-ÿπ .,+\-*/^()]+", funcao):
            raise RecusaAgente("funcao: use x, números, + - * / ^, parênteses e sen, cos, tg, raiz, abs, ln, log, exp, pi, e")
        it["funcao"] = funcao
    else:
        m = indice()["modelo_por_id"].get(modelo)
        if not m:
            raise RecusaAgente("modelo: id inexistente; veja listar_modelos")
        it["modelo"] = m["id"]
        faixa_padrao = (float(m["x"][0]), float(m["x"][1]))
        params = spec.get("parametros") or {}
        if not isinstance(params, dict):
            raise RecusaAgente("parametros: esperado um objeto {nome: valor}")
        decl = {p["n"]: p for p in m["params"]}
        valores = {}
        for nome, v in params.items():
            if nome not in decl:
                raise RecusaAgente(f"parametros: {nome} não existe no modelo (tem: {', '.join(decl)})")
            p = decl[nome]
            valores[nome] = num_agente(params, nome, min(p["min"], p["v"]), max(p["max"], p["v"]))
        if valores:
            it["parametros"] = valores
    x0 = num_agente(spec, "x_min", -1e9, 1e9, faixa_padrao[0])
    x1 = num_agente(spec, "x_max", -1e9, 1e9, faixa_padrao[1])
    if not x1 > x0:
        raise RecusaAgente("x_max precisa ser maior que x_min")
    it["faixa"] = [x0, x1]
    if spec.get("y_min") is not None or spec.get("y_max") is not None:
        y0, y1 = num_agente(spec, "y_min", -1e9, 1e9), num_agente(spec, "y_max", -1e9, 1e9)
        if not y1 > y0:
            raise RecusaAgente("y_max precisa ser maior que y_min")
        it["faixa_y"] = [y0, y1]
    w = num_agente(spec, "w", 80, 5000, min(largura_util(board), 640.0))
    h = num_agente(spec, "h", 60, 5000, round(w * 0.62))
    x, y, aviso = posicionar(board, spec, w, h)
    it.update({"x": x, "y": y, "w": w, "h": h, "color": cor_agente(spec, padrao="#0078d4"),
               "eixos": spec.get("eixos") is not False, "rotulo": spec.get("rotulo") is not False and funcao is not None})
    return it, aviso


def resumo_item(it: dict, L: dict | None) -> dict:
    """Item sem os campos pesados (pontos do traço, imagem embutida): o agente recebe o que importa."""
    r = {k: v for k, v in it.items() if k not in ("pts", "src", "ink")}
    if isinstance(it.get("pts"), list):
        r["n_pontos"] = len(it["pts"]) // (3 if it.get("type") == "stroke" else 2)
    src = it.get("src")
    if isinstance(src, str):
        r["imagem"] = "reserva" if src == SRC_RESERVA else "arquivo" if src.startswith("/assets/") else "embutida"
    if L:
        r["pagina"] = pagina_de(L, it) + 1
    return r


def quadro_para_agente(bid: str, board: dict, detalhe: str) -> dict:
    L = board.get("layout") if tem_paginas(board) else None
    itens = [i for i in board.get("items", []) if isinstance(i, dict)]
    r = {"quadro": bid, "titulo": board.get("title") or "Sem título", "pasta": nome_pasta(board.get("folder")),
         "formato": (L or {}).get("kind", "infinito") if L else "infinito",
         "paginas": int(numero(L.get("count"))) if L else None,
         "largura_pagina": numero(L.get("w")) if L else None, "altura_pagina": numero(L.get("h")) if L else None,
         "fundo": {"cor": (board.get("background") or {}).get("color", "#ffffff"),
                   "padrao": (board.get("background") or {}).get("pattern", "none")},
         "revisao": board.get("_rev", 0), "criado_por": board.get("criado_por"),
         "aberto": bid in quadros_abertos(), "n_itens": len(itens)}
    if detalhe == "completo":
        r["itens"] = itens
    else:
        r["itens"] = [resumo_item(i, L) for i in itens[:2000]]
        if len(itens) > 2000:
            r["itens_cortados"] = True
    return r


def ler_quadro_disco(bid: str) -> dict:
    arq = arq_quadro(bid)
    if not arq.exists():
        raise RecusaAgente("quadro não encontrado", 404)
    try:
        board = json.loads(arq.read_text(encoding="utf-8"))
        if not isinstance(board, dict) or not isinstance(board.get("items", []), list):
            raise ValueError
    except ValueError:
        raise RecusaAgente("o arquivo deste quadro está danificado; abra-o no Giz Livre", 500)
    board.setdefault("items", [])
    return board


def conferir_quadro_para_agente(bid: str, cfg: dict, board: dict | None = None) -> dict:
    """As regras de toda gravação do agente: quadro aberto na tela recusa; no nível 2, só os quadros que ele criou."""
    if bid in quadros_abertos():
        raise RecusaAgente("Este quadro está aberto no Giz Livre. Feche-o (volte à galeria), ou o professor escolhe o "
                           "nível 4 no Giz Livre para o agente acrescentar e mudar itens no quadro aberto (a mudança "
                           "aparece na hora). Criar quadros novos e ler continuam liberados.", 409)
    board = board if board is not None else ler_quadro_disco(bid)
    if cfg["nivel"] < 3 and board.get("criado_por") != "agente":
        raise RecusaAgente("No nível 2 (Criar quadros novos) o agente só mexe nos quadros que ele criou. Para "
                           "editar outros quadros fechados, o professor escolhe o nível 3 no Giz Livre.", 403)
    return board


# ---- F6, leva 2 (30/11/2026): editar o que existe, páginas, versões (D2) e organizar ----
VERSOES_IA = 20                      # D2: as 20 últimas versões de cada quadro mexido pela IA (quadro fechado)
VERSAO_OK = re.compile(r"^\d{13}(-\d{1,3})?\Z")


def pasta_versoes(bid: str) -> Path:
    """<dados>/.agente/versoes/<id>: a pasta das versões de um quadro (id conferido pela trava central do S1)."""
    if not ID_OK.match(bid or ""):
        raise CaminhoRecusado(f"id de quadro recusado: {bid!r}"[:200])
    return dentro_da_pasta(dentro_da_pasta(pasta_agente(), "versoes"), bid)


def guardar_versao_ia(bid: str, board: dict) -> None:
    """Antes de uma mudança da IA num quadro fechado: guarda como estava (D2) e deixa só as VERSOES_IA mais novas."""
    pasta = pasta_versoes(bid)
    pasta.mkdir(parents=True, exist_ok=True)
    nome, n = str(int(time.time() * 1000)), 1
    while dentro_da_pasta(pasta, nome + ".json").exists():
        n += 1
        nome = f"{int(time.time() * 1000)}-{n}"
    gravar_atomico(dentro_da_pasta(pasta, nome + ".json"), json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    for velha in sorted(pasta.glob("*.json"), key=lambda a: a.name)[:-VERSOES_IA]:
        apagar_ou_registrar(velha)


def versoes_ia(bid: str) -> list:
    try:
        pasta = pasta_versoes(bid)
    except CaminhoRecusado:
        return []
    if not pasta.is_dir():
        return []
    out = []
    for arq in sorted(pasta.glob("*.json"), key=lambda a: a.name, reverse=True):
        if not VERSAO_OK.match(arq.stem):
            continue
        try:
            b = json.loads(arq.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        out.append({"nome": arq.stem, "quando": int(arq.stem.split("-")[0]), "titulo": str(b.get("title") or "Sem título")[:200],
                    "itens": len(b.get("items") or []), "paginas": int(numero((b.get("layout") or {}).get("count")) or 0) or None})
    return out


def voltar_versao_ia(bid: str, nome: str) -> dict:
    """A galeria volta o quadro a uma versão guardada; o estado de agora também vira versão (dá para voltar de novo)."""
    if not isinstance(nome, str) or not VERSAO_OK.match(nome):
        raise ValueError("versão inválida")
    if bid in quadros_abertos():
        raise RecusaAgente("O quadro está aberto numa janela: feche-o para voltar a uma versão.", 409)
    arq = dentro_da_pasta(pasta_versoes(bid), nome + ".json")
    if not arq.is_file():
        raise FileNotFoundError(nome)
    with trava(bid):
        versao = json.loads(arq.read_text(encoding="utf-8"))
        if not isinstance(versao, dict) or not isinstance(versao.get("items"), list):
            raise ValueError("versão danificada")
        atual = json.loads(arq_quadro(bid).read_text(encoding="utf-8")) if arq_quadro(bid).exists() else {}
        if atual:
            guardar_versao_ia(bid, atual)
        versao["_rev"] = int(numero(atual.get("_rev"))) + 1
        versao["_meta"] = int(numero(atual.get("_meta"))) + 1   # uma janela que abrir depois fica com o nome da versão
        versao["updated"] = int(time.time() * 1000)
        gravar_atomico(arq_quadro(bid), json.dumps(versao, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    return versao


def mover_item(it: dict, dx: float, dy: float) -> dict:
    """Cópia do item andada (dx, dy), qualquer que seja o tipo."""
    n = dict(it)
    if it.get("type") == "stroke" and isinstance(it.get("pts"), list):
        p = list(it["pts"])
        for i in range(0, len(p) - 2, 3):
            p[i], p[i + 1] = numero(p[i]) + dx, numero(p[i + 1]) + dy
        n["pts"] = p
    elif it.get("type") == "shape" and it.get("kind") == "polygon" and isinstance(it.get("pts"), list):
        p = list(it["pts"])
        for i in range(0, len(p) - 1, 2):
            p[i], p[i + 1] = numero(p[i]) + dx, numero(p[i + 1]) + dy
        n["pts"] = p
    elif it.get("type") == "shape":
        for k in ("x1", "x2"):
            n[k] = numero(it.get(k)) + dx
        for k in ("y1", "y2"):
            n[k] = numero(it.get(k)) + dy
    else:
        n["x"], n["y"] = numero(it.get("x")) + dx, numero(it.get("y")) + dy
    return n


def escalar_item(it: dict, kx: float, ky: float) -> dict:
    """Cópia do item com o tamanho multiplicado por (kx, ky), preso pelo canto de cima, à esquerda."""
    x0, y0, _, _ = caixa(it)
    n = dict(it)
    if it.get("type") == "stroke" and isinstance(it.get("pts"), list):
        p = list(it["pts"])
        for i in range(0, len(p) - 2, 3):
            p[i], p[i + 1] = x0 + (numero(p[i]) - x0) * kx, y0 + (numero(p[i + 1]) - y0) * ky
        n["pts"] = p
    elif it.get("type") == "shape" and it.get("kind") == "polygon" and isinstance(it.get("pts"), list):
        p = list(it["pts"])
        for i in range(0, len(p) - 1, 2):
            p[i], p[i + 1] = x0 + (numero(p[i]) - x0) * kx, y0 + (numero(p[i + 1]) - y0) * ky
        n["pts"] = p
    elif it.get("type") == "shape":
        for k in ("x1", "x2"):
            n[k] = x0 + (numero(it.get(k)) - x0) * kx
        for k in ("y1", "y2"):
            n[k] = y0 + (numero(it.get(k)) - y0) * ky
    else:
        n["w"] = numero(it.get("w")) * kx
        if "h" in it:
            n["h"] = numero(it.get("h")) * ky
        if it.get("type") == "text" and numero(it.get("size")):
            n["size"] = numero(it.get("size")) * min(kx, ky)   # o texto cresce com a caixa
    return n


def item_mexivel(it: dict) -> None:
    """O agente não mexe no que o professor travou (cadeado, F5) nem no fundo de página importado (PDF, slide)."""
    if it.get("travado"):
        raise RecusaAgente(f"o item {it.get('id')} está travado pelo professor (cadeado); ele destrava se quiser")
    if it.get("locked"):
        raise RecusaAgente(f"o item {it.get('id')} é o fundo de uma página importada (PDF ou slide); para trocar a "
                           "página, use mexer_paginas")


def origem_pagina(board: dict, spec: dict) -> tuple:
    """(x, y) do canto da página pedida (`pagina`, a partir de 1); sem página, (0, 0) do quadro."""
    if spec.get("pagina") is None:
        return 0.0, 0.0
    if not tem_paginas(board):
        raise RecusaAgente("pagina: só em quadro com páginas")
    L = board["layout"]
    n = int(numero(L.get("count")) or 1)
    pg = int(num_agente(spec, "pagina", 1, n))
    return 0.0, (pg - 1) * (numero(L.get("h")) + numero(L.get("gap")))


def editar_itens(board: dict, spec: dict) -> dict:
    """F6, parte 1: mudanças por id: x e y (do canto do item, contando da página se vier `pagina`), largura e altura
    (uma só mantém a proporção), cor (#rrggbb) e texto (texto e nota)."""
    mudancas = spec.get("mudancas")
    if not isinstance(mudancas, list) or not 1 <= len(mudancas) <= 200 or not all(isinstance(m, dict) for m in mudancas):
        raise RecusaAgente("mudancas: lista com 1 a 200 pedidos {id, ...}")
    por_id = {i.get("id"): k for k, i in enumerate(board["items"]) if isinstance(i, dict)}
    itens = list(board["items"])
    for n, m in enumerate(mudancas, 1):
        try:
            k = por_id.get(m.get("id"))
            if k is None:
                raise RecusaAgente(f"id {str(m.get('id'))[:40]!r}: não existe neste quadro (veja ler_quadro)", 404)
            it = itens[k]
            item_mexivel(it)
            campos = set(m) - {"id"}
            if not campos or not campos <= {"x", "y", "pagina", "largura", "altura", "cor", "texto"}:
                raise RecusaAgente("use x, y, pagina, largura, altura, cor e texto")
            x0, y0, w0, h0 = caixa(it)
            if "largura" in m or "altura" in m:
                w = num_agente(m, "largura", 4, 20000, w0 or 1) if "largura" in m else None
                h = num_agente(m, "altura", 4, 20000, h0 or 1) if "altura" in m else None
                kx = (w / w0) if w is not None and w0 else None
                ky = (h / h0) if h is not None and h0 else None
                kx, ky = kx or ky or 1, ky or kx or 1   # só uma: mantém a proporção
                it = escalar_item(it, kx, ky)
            if {"x", "y", "pagina"} & campos:
                ox, oy = origem_pagina(board, m)
                x1, y1, _, _ = caixa(it)
                rel_x, rel_y = x1 - ox, y1 - oy
                if m.get("pagina") is not None and tem_paginas(board):   # sem x/y: o mesmo lugar, na outra página
                    L = board["layout"]
                    passo = numero(L.get("h")) + numero(L.get("gap"))
                    rel_y = y1 - pagina_de(L, it) * passo
                nx = num_agente(m, "x", -100000, 100000, rel_x) + ox
                ny = num_agente(m, "y", -100000, 1000000, rel_y) + oy
                it = mover_item(it, nx - x1, ny - y1)
            if "cor" in m:
                it = {**it, "color": cor_agente(m)}
            if "texto" in m:
                if it.get("type") not in ("text", "note"):
                    raise RecusaAgente("texto: só em texto e nota")
                it = {**it, "text": texto_limpo(m.get("texto"), 20000, "texto")}
            itens[k] = it
        except RecusaAgente as e:
            raise RecusaAgente(f"mudança {n}: {e}; nada foi alterado", e.status)
    board["items"] = itens
    return {"itens_mudados": [m["id"] for m in mudancas]}


def apagar_itens(board: dict, spec: dict) -> dict:
    """F6, parte 1: tira itens por id. Nunca de vez: com o quadro aberto, vai para o Desfazer; fechado, a versão de
    antes fica guardada (D2) e a galeria volta a ela."""
    ids = spec.get("ids")
    if not isinstance(ids, list) or not 1 <= len(ids) <= 500 or not all(isinstance(i, str) for i in ids):
        raise RecusaAgente("ids: lista com 1 a 500 ids (de ler_quadro)")
    por_id = {i.get("id"): i for i in board["items"] if isinstance(i, dict)}
    faltam = [i for i in ids if i not in por_id]
    if faltam:
        raise RecusaAgente(f"ids que não existem neste quadro: {', '.join(faltam[:5])}; nada foi apagado", 404)
    for i in ids:
        item_mexivel(por_id[i])
    fora = set(ids)
    board["items"] = [i for i in board["items"] if not (isinstance(i, dict) and i.get("id") in fora)]
    return {"itens_apagados": len(fora)}


def mexer_paginas(board: dict, spec: dict) -> dict:
    """F6, parte 1: apagar, duplicar ou mover uma página. O que está nela vai junto, e os marcadores seguem."""
    if not tem_paginas(board):
        raise RecusaAgente("mexer_paginas: só em quadro com páginas")
    L = dict(board["layout"])
    n = int(numero(L.get("count")) or 1)
    passo = numero(L.get("h")) + numero(L.get("gap"))
    acao = spec.get("acao")
    if acao not in ("apagar", "duplicar", "mover"):
        raise RecusaAgente("acao: apagar, duplicar ou mover")
    p = int(num_agente(spec, "pagina", 1, n)) - 1
    itens = [i for i in board["items"] if isinstance(i, dict)]
    na = lambda i: pagina_de(L, i)
    marcadores = [m for m in board.get("marcadores") or [] if isinstance(m, dict)]
    pg_mk = lambda m: max(0, min(n - 1, int(numero(m.get("cy")) // passo))) if passo else 0

    def mk_desloca(m, dpag):
        out = {**m, "cy": numero(m.get("cy")) + dpag * passo}
        if isinstance(m.get("pagina"), int):
            out["pagina"] = m["pagina"] + dpag
        return out

    if acao == "apagar":
        if n <= 1:
            raise RecusaAgente("o quadro só tem uma página")
        for i in itens:
            if na(i) == p:
                item_mexivel(i)
        board["items"] = [deslocar_y(i, -passo) if na(i) > p else i for i in itens if na(i) != p]
        board["marcadores"] = [mk_desloca(m, -1) if pg_mk(m) > p else m for m in marcadores if pg_mk(m) != p]
        L["count"] = n - 1
    elif acao == "duplicar":
        if n + 1 > MAX_PAGINAS:
            raise RecusaAgente(f"o quadro pode ter no máximo {MAX_PAGINAS} páginas")
        copias = [{**deslocar_y(i, passo), "id": novo_id_item()} for i in itens if na(i) == p]
        for c in copias:
            c.pop("travado", None)
        board["items"] = [deslocar_y(i, passo) if na(i) > p else i for i in itens] + copias
        board["marcadores"] = [mk_desloca(m, 1) if pg_mk(m) > p else m for m in marcadores]
        L["count"] = n + 1
    else:
        q = int(num_agente(spec, "para", 1, n)) - 1
        ordem = list(range(n))
        ordem.insert(q, ordem.pop(p))
        nova = {velha: k for k, velha in enumerate(ordem)}
        board["items"] = [deslocar_y(i, (nova[na(i)] - na(i)) * passo) if nova[na(i)] != na(i) else i for i in itens]
        board["marcadores"] = [mk_desloca(m, nova[pg_mk(m)] - pg_mk(m)) if nova[pg_mk(m)] != pg_mk(m) else m for m in marcadores]
    if not board.get("marcadores"):
        board.pop("marcadores", None)
    board["layout"] = L
    return {"paginas": L["count"]}


def esconder_itens(board: dict, spec: dict) -> dict:
    """F6, parte 4: esconder até a aula (os itens aparecem com Revelar, na ordem da lista) ou mostrar de novo."""
    ids = spec.get("ids")
    if not isinstance(ids, list) or not 1 <= len(ids) <= 500 or not all(isinstance(i, str) for i in ids):
        raise RecusaAgente("ids: lista com 1 a 500 ids (de ler_quadro), na ordem em que devem aparecer na aula")
    por_id = {i.get("id"): i for i in board["items"] if isinstance(i, dict)}
    faltam = [i for i in ids if i not in por_id]
    if faltam:
        raise RecusaAgente(f"ids que não existem neste quadro: {', '.join(faltam[:5])}", 404)
    mostrar = spec.get("mostrar") is True
    n = max([int(numero(i.get("revelar"))) for i in board["items"] if isinstance(i, dict) and i.get("revelar") is not None] or [0])
    ordem = {}
    for i in ids:
        if not mostrar and por_id[i].get("revelar") is None and i not in ordem:
            n += 1
            ordem[i] = n
    fora = set(ids)
    novos = []
    for i in board["items"]:
        if isinstance(i, dict) and i.get("id") in fora:
            if mostrar:
                i = {k: v for k, v in i.items() if k != "revelar"}
            elif i["id"] in ordem:
                i = {**i, "revelar": ordem[i["id"]]}
        novos.append(i)
    board["items"] = novos
    return {"escondidos": 0 if mostrar else len(ordem), "mostrados": len(fora) if mostrar else 0}


def novo_marcador(board: dict, spec: dict) -> dict:
    """O marcador pedido pelo agente: num ponto (x, y da página) ou na página inteira."""
    nome = re.sub(r"\s+", " ", texto_limpo(spec.get("nome") or "Marcador", 120, "nome", linhas=False)).strip() or "Marcador"
    L = board.get("layout") if tem_paginas(board) else None
    ox, oy = origem_pagina(board, spec)
    if spec.get("x") is not None or spec.get("y") is not None or not L:
        cx = num_agente(spec, "x", -100000, 100000, 640.0) + ox
        cy = num_agente(spec, "y", -100000, 1000000, 360.0) + oy
        w = num_agente(spec, "largura", 50, 20000, 900.0)
    else:   # a página inteira, como o "Marcar" da apresentação
        cx, cy, w = numero(L.get("w")) / 2, oy + numero(L.get("h")) / 2, numero(L.get("w"))
    m = {"id": "mk" + secrets.token_hex(6), "nome": nome, "cx": cx, "cy": cy, "w": w, "criado": int(time.time() * 1000)}
    if L:
        m["pagina"] = pagina_de(L, {"type": "image", "x": cx, "y": cy, "w": 0, "h": 0}) + 1
    return m


def marcar_agente(bid: str, spec: dict, cfg: dict) -> dict:
    """F6, parte 4: um marcador (fitinha) no quadro. Fechado: pelo mesmo caminho da galeria. Aberto (nível 4): pela
    mudança ao vivo, para a fitinha aparecer na hora e o Ctrl+Z tirar."""
    if cfg["nivel"] >= 4 and bid in quadros_abertos():
        feito = {}

        def mudar(b):
            if len(b.get("marcadores") or []) >= MAX_MARCADORES:
                raise RecusaAgente(f"Este quadro já tem {MAX_MARCADORES} marcadores.")
            feito["m"] = novo_marcador(b, spec)
            b["marcadores"] = [*(b.get("marcadores") or []), feito["m"]]
            return {}
        r = alterar_ao_vivo(bid, cfg, mudar)
        m = feito["m"]
        return {"marcador": m["id"], "nome": m["nome"], "pagina": m.get("pagina"), "ao_vivo": True, "revisao": r.get("revisao")}
    board = ler_quadro_disco(bid)
    m = novo_marcador(board, spec)
    nome = m["nome"]
    try:
        r = mudar_marcadores({"novos": [{"quadro": bid, "marcador": m}]})
    except ValueError as e:
        raise RecusaAgente(str(e))
    return {"marcador": m["id"], "nome": nome, "pagina": m.get("pagina"), "versao_marcadores": r["versoes"].get(bid)}


def duplicar_quadro_agente(bid: str, spec: dict) -> dict:
    """F6, parte 2: cópia de um quadro (ids novos, sem os marcadores), como um quadro do agente."""
    origem = ler_quadro_disco(bid)
    titulo = spec.get("titulo")
    titulo = re.sub(r"\s+", " ", texto_limpo(titulo, 200, "titulo", linhas=False)).strip() if titulo is not None else ""
    titulo = titulo or (str(origem.get("title") or "Sem título")[:192] + " (cópia)")
    grupos = {}
    itens = []
    for i in origem.get("items") or []:
        if not isinstance(i, dict):
            continue
        c = {**i, "id": novo_id_item()}
        if i.get("grp"):
            c["grp"] = grupos.setdefault(i["grp"], novo_id_item())
        c.pop("travado", None)
        itens.append(c)
    board = {k: v for k, v in origem.items() if k not in ("items", "marcadores", "_mkv", "_rev", "_meta", "trazido_de")}
    board.update({"title": titulo, "items": itens, "criado_por": "agente", "updated": int(time.time() * 1000), "_rev": 1})
    pasta = pasta_do_agente(spec.get("pasta")) if spec.get("pasta") is not None else nome_pasta(origem.get("folder"))
    board.pop("folder", None)
    if pasta:
        board["folder"] = pasta

    def candidatos():
        while True:
            yield "ag" + format(int(time.time() * 1000), "x") + secrets.token_hex(3)

    with id_publicavel(candidatos()) as novo:
        gravar_atomico(arq_quadro(novo), json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    return {"quadro": novo, "titulo": titulo, "pasta": pasta, "copia_de": bid}


def sem_acento(t: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", str(t)) if unicodedata.category(c) != "Mn").lower()


def procurar_quadros(texto: str, limite_n: int = 50) -> list:
    """F6, parte 2: procura pelo conteúdo (título, textos, notas, notas do professor, fórmulas e nomes das formas),
    sem acento e sem caixa. Devolve o quadro, a página e um trecho."""
    alvo = sem_acento(texto).strip()
    if len(alvo) < 2:
        raise RecusaAgente("texto: pelo menos 2 letras")
    achados = []
    for arq in sorted(DADOS.glob("*.json"), key=lambda a: a.stat().st_mtime, reverse=True):
        if not ID_OK.match(arq.stem):
            continue
        try:
            b = json.loads(arq.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        L = b.get("layout") if tem_paginas(b) else None
        titulo = str(b.get("title") or "Sem título")
        if alvo in sem_acento(titulo):
            achados.append({"quadro": arq.stem, "titulo": titulo, "onde": "título", "trecho": titulo[:160]})
        for it in b.get("items") or []:
            if not isinstance(it, dict):
                continue
            for campo in ("text", "texto", "latex", "nome", "titulo"):
                v = it.get(campo)
                if isinstance(v, str) and alvo in sem_acento(v):
                    k = sem_acento(v).find(alvo)
                    achados.append({"quadro": arq.stem, "titulo": titulo, "onde": it.get("type"), "id": it.get("id"),
                                    "pagina": pagina_de(L, it) + 1 if L else None,
                                    "trecho": v[max(0, k - 50):k + len(alvo) + 70].replace("\n", " ")})
                    break
            if len(achados) >= limite_n:
                return achados
    return achados

# ---- F6, parte 5 (30/11/2026): exportar o quadro em PDF (decisão D5 do professor) ----
# Só para Documentos, Área de Trabalho ou Downloads (e subpastas), sem sobrescrever (" (2)"). O PDF é desenhado pela
# janela do Giz Livre, como o "Exportar PDF" de sempre; sem janela aberta, o agente recebe "abra o Giz Livre".
PASTAS_EXPORTAR = {"Documentos": "Personal", "Área de Trabalho": "Desktop", "Downloads": "{374DE290-123F-4565-9164-39C4925E467B}"}
PARTE_PASTA_OK = re.compile(r"^[^\\/:*?\"<>|\x00-\x1f]{1,80}\Z")
VIVO_ARQUIVOS: dict[str, bytes] = {}   # id do comando -> o PDF que a janela gerou


def pasta_para_exportar(nome: str) -> Path:
    if nome not in PASTAS_EXPORTAR:
        raise RecusaAgente("pasta: Documentos, Área de Trabalho ou Downloads")
    base = os.environ.get("GIZ_EXPORTAR_BASE")   # os testes nunca gravam nas pastas de verdade do professor
    if base:
        return Path(base) / nome
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as k:
            return Path(os.path.expandvars(winreg.QueryValueEx(k, PASTAS_EXPORTAR[nome])[0]))
    except Exception:
        return Path.home() / {"Documentos": "Documents", "Área de Trabalho": "Desktop", "Downloads": "Downloads"}[nome]


def destino_do_pdf(spec: dict, titulo: str) -> Path:
    """O arquivo novo: <pasta>/<subpasta>/<nome>.pdf, sempre dentro da pasta escolhida e sem sobrescrever."""
    base = pasta_para_exportar(spec.get("pasta") or "Documentos")
    sub = spec.get("subpasta") or ""
    if not isinstance(sub, str):
        raise RecusaAgente("subpasta: um texto, como Aulas/Física")
    partes = [x.strip() for x in sub.replace("\\", "/").split("/") if x.strip()]
    if len(partes) > 5 or any(x in (".", "..") or x.endswith(".") or not PARTE_PASTA_OK.match(x) or RESERVADO_WINDOWS.match(x) for x in partes):
        raise RecusaAgente("subpasta: até 5 nomes de pasta, sem ..")
    pasta = base.joinpath(*partes)
    b, a = os.path.normpath(os.path.abspath(base)), os.path.normpath(os.path.abspath(pasta))
    if a != b and not a.startswith(b + os.sep):
        raise RecusaAgente("subpasta: fora da pasta escolhida")
    nome = spec.get("nome") or titulo or "Quadro"
    if not isinstance(nome, str):
        raise RecusaAgente("nome: um texto")
    nome = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", nome).strip().rstrip(".")[:120] or "Quadro"
    if nome.lower().endswith(".pdf"):
        nome = nome[:-4]
    if RESERVADO_WINDOWS.match(nome):
        nome = "_" + nome
    pasta.mkdir(parents=True, exist_ok=True)
    alvo, k = Path(a) / f"{nome}.pdf", 2
    while alvo.exists():
        alvo, k = Path(a) / f"{nome} ({k}).pdf", k + 1
    return alvo


def janela_qualquer_ouvindo() -> str | None:
    agora = time.time()
    with VIVO_COND:
        prontas = sorted(((t, j) for j, t in VIVO_OUVINDO.items() if agora - t <= VIVO_OUVINDO_S), reverse=True)
    return prontas[0][1] if prontas else None


def exportar_pdf_agente(bid: str, spec: dict) -> dict:
    board = ler_quadro_disco(bid)
    alvo = destino_do_pdf(spec, str(board.get("title") or "Quadro"))
    janela = janela_qualquer_ouvindo()
    if not janela:
        raise RecusaAgente("Abra o Giz Livre para exportar: o PDF é desenhado pela janela do programa.", 409)
    resp = pedir_ao_vivo(janela, {"tipo": "exportar_pdf", "quadro": bid})
    with VIVO_COND:
        pdf = VIVO_ARQUIVOS.pop(resp.get("_id"), None)
    if not resp.get("ok") or not pdf:
        raise RecusaAgente(str(resp.get("erro") or "a janela não conseguiu gerar o PDF")[:300], 409)
    if not pdf.startswith(b"%PDF-"):
        raise RecusaAgente("a janela mandou um arquivo que não é PDF", 500)
    with open(alvo, "xb") as f:   # x: nunca sobrescreve, nem numa corrida
        f.write(pdf)
    return {"arquivo": str(alvo), "bytes": len(pdf)}

# ---- F6, parte 6 (30/11/2026): o agente no quadro aberto ----
# Com o nível 4, a mudança num quadro aberto não vai para o disco: o servidor calcula a diferença (itens novos, mudados
# e tirados; páginas, título e fundo) e a entrega à janela que tem o quadro, que espera comandos por /api/agente-vivo/fila
# (até VIVO_FILA_S segundos por pedido). A página aplica tudo numa entrada só do Desfazer, fora de qualquer gesto do
# professor, grava e responde por /api/agente-vivo/resposta; o agente espera até VIVO_RESPOSTA_S segundos.
VIVO_FILA_S = 25
VIVO_RESPOSTA_S = 30
VIVO_OUVINDO_S = 35          # a janela que perguntou na fila há menos que isto ainda está ouvindo
VIVO_COND = threading.Condition()
VIVO_FILAS: dict[str, list] = {}      # janela -> comandos esperando a página
VIVO_OUVINDO: dict[str, float] = {}   # janela -> última vez que ela perguntou na fila
VIVO_RESPOSTAS: dict[str, dict] = {}  # id do comando -> resposta da página


def janela_ouvindo(bid: str) -> str | None:
    agora = time.time()
    with TRAVA_GERAL:
        janelas = [j for j, (q, t) in ABERTOS.items() if q == bid and agora - t <= VALIDADE_ABERTO]
    with VIVO_COND:
        prontas = [j for j in janelas if agora - VIVO_OUVINDO.get(j, 0) <= VIVO_OUVINDO_S]
    return prontas[0] if prontas else None


def diferenca_quadro(antes: dict, depois: dict) -> dict:
    """O que mudou de `antes` para `depois`: itens novos (na ordem), mudados e tirados (por id), e páginas, título e
    fundo se mudaram. A página aplica isso por cima do que ela tem (que pode ter mudanças ainda não gravadas)."""
    a = {i["id"]: i for i in antes.get("items", []) if isinstance(i, dict) and isinstance(i.get("id"), str)}
    itens = [i for i in depois.get("items", []) if isinstance(i, dict)]
    ids = {i.get("id") for i in itens}
    d = {"novos": [i for i in itens if i.get("id") not in a],
         "mudados": [i for i in itens if i.get("id") in a and i != a[i["id"]]],
         "tirados": [k for k in a if k not in ids]}
    for k in ("layout", "title", "background"):
        if depois.get(k) != antes.get(k):
            d[k] = depois.get(k)
    # os marcadores que mudaram (páginas apagadas, duplicadas ou movidas): a janela os leva com o mesmo caminho do
    # professor (gravação própria, /api/marcadores) e na mesma entrada do Desfazer
    ma = {m.get("id"): m for m in antes.get("marcadores") or [] if isinstance(m, dict)}
    md = {m.get("id"): m for m in depois.get("marcadores") or [] if isinstance(m, dict)}
    saem = [m for k, m in ma.items() if md.get(k) != m]
    ficam = [m for k, m in md.items() if ma.get(k) != m]
    if saem or ficam:
        d["marcadores"] = {"antes": saem, "depois": ficam}
    return d


def pedir_ao_vivo(janela: str, comando: dict) -> dict:
    comando = {**comando, "id": secrets.token_hex(8)}
    fim = time.time() + VIVO_RESPOSTA_S
    with VIVO_COND:
        VIVO_FILAS.setdefault(janela, []).append(comando)
        VIVO_COND.notify_all()
        while comando["id"] not in VIVO_RESPOSTAS:
            falta = fim - time.time()
            if falta <= 0:
                fila = VIVO_FILAS.get(janela, [])
                if comando in fila:
                    fila.remove(comando)
                raise RecusaAgente("A janela do Giz Livre não respondeu a tempo (o professor pode estar com uma "
                                   "pergunta aberta na tela). Nada mudou; tente de novo.", 504)
            VIVO_COND.wait(falta)
        return {**VIVO_RESPOSTAS.pop(comando["id"]), "_id": comando["id"]}


def esperar_comando(janela: str) -> dict | None:
    fim = time.time() + VIVO_FILA_S
    with VIVO_COND:
        while True:
            VIVO_OUVINDO[janela] = time.time()
            fila = VIVO_FILAS.get(janela)
            if fila:
                return fila.pop(0)
            falta = fim - time.time()
            if falta <= 0 or SAINDO:
                return None
            VIVO_COND.wait(min(falta, 5))


def responder_comando(cid: str, resposta: dict) -> None:
    with VIVO_COND:
        VIVO_RESPOSTAS[cid] = resposta
        for k in list(VIVO_RESPOSTAS)[:-100]:   # respostas que ninguém veio buscar (o agente desistiu)
            VIVO_RESPOSTAS.pop(k, None)
        VIVO_COND.notify_all()


def alterar_ao_vivo(bid: str, cfg: dict, mudar) -> dict:
    if cfg["nivel"] < 4:
        conferir_quadro_para_agente(bid, cfg, {})   # recusa com a mensagem do quadro aberto
    janela = janela_ouvindo(bid)
    if not janela:
        raise RecusaAgente("O quadro está aberto numa janela do Giz Livre que não recebe o agente (uma versão "
                           "antiga da página). Peça ao professor para voltar à galeria e abrir o quadro de novo.", 409)
    with trava(bid):
        antes = ler_quadro_disco(bid)
        depois = copy.deepcopy(antes)
        resultado = mudar(depois)
    mudanca = diferenca_quadro(antes, depois)
    resp = pedir_ao_vivo(janela, {"quadro": bid, "mudanca": mudanca})
    if not resp.get("ok"):
        raise RecusaAgente(str(resp.get("erro") or "a janela do Giz Livre recusou")[:300], 409)
    resultado["ao_vivo"] = True
    if type(resp.get("revisao")) is int:
        resultado["revisao"] = resp["revisao"]
    return resultado


def alterar_quadro(bid: str, cfg: dict, mudar) -> dict:
    """Lê, confere permissão e quadro aberto, aplica `mudar(board)` e grava com a mesma revisão do PUT da página."""
    if bid in quadros_abertos():
        return alterar_ao_vivo(bid, cfg, mudar)
    with trava(bid):
        board = conferir_quadro_para_agente(bid, cfg, ler_quadro_disco(bid))
        antes = copy.deepcopy(board)
        resultado = mudar(board)
        guardar_versao_ia(bid, antes)   # D2: a galeria volta a ela ("Voltar à versão antes da IA")
        board["updated"] = int(time.time() * 1000)
        board["_rev"] = board.get("_rev", 0) + 1
        gravar_atomico(arq_quadro(bid), json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    resultado["revisao"] = board["_rev"]
    return resultado


def criar_quadro_agente(spec: dict) -> dict:
    titulo = re.sub(r"\s+", " ", texto_limpo(spec.get("titulo"), 200, "titulo", linhas=False)).strip()
    if not titulo:
        raise RecusaAgente("titulo: obrigatório")
    formato = spec.get("formato")
    if formato is None:
        formato = "a4" if spec.get("paginas") is not None else "infinito"
    board = {"version": 2, "title": titulo, "criado_por": "agente", "items": []}
    if formato != "infinito":
        if formato not in FORMATOS:
            raise RecusaAgente("formato: infinito, " + ", ".join(FORMATOS))
        w, h = FORMATOS[formato]
        n = int(num_agente(spec, "paginas", 1, 200, 1))
        board["layout"] = {"mode": "pages", "kind": formato, "w": w, "h": h, "gap": 48, "count": n}
    elif spec.get("paginas") is not None:
        raise RecusaAgente("paginas: só em quadro com páginas (formato a4, a4l, a3l, s169 ou s43)")
    fundo = spec.get("fundo") or {}
    if not isinstance(fundo, dict):
        raise RecusaAgente("fundo: esperado {cor, padrao}")
    padrao = fundo.get("padrao", "none")
    if padrao not in indice()["folha_ids"]:
        raise RecusaAgente("fundo.padrao: folha inexistente; algumas: none, grid, lines, notebook, cartesian, dots")
    board["background"] = {"color": cor_agente(fundo, padrao="#ffffff"), "pattern": padrao}
    pasta = pasta_do_agente(spec.get("pasta") or "")
    if pasta:
        board["folder"] = pasta
    board["updated"] = int(time.time() * 1000)
    board["_rev"] = 1
    def candidatos():
        while True:
            yield "ag" + format(int(time.time() * 1000), "x") + secrets.token_hex(3)

    with id_publicavel(candidatos()) as bid:
        gravar_atomico(arq_quadro(bid), json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    return {"quadro": bid, "titulo": titulo, "paginas": board.get("layout", {}).get("count"), "revisao": 1,
            "itens_criados": []}


def adicionar_paginas(board: dict, spec: dict) -> dict:
    if not tem_paginas(board):
        raise RecusaAgente("adicionar_pagina: só em quadro com páginas")
    L = dict(board["layout"])
    n = max(1, int(numero(L.get("count")) or 1))
    q = int(num_agente(spec, "quantidade", 1, 50, 1))
    if n + q > MAX_PAGINAS:
        raise RecusaAgente(f"quantidade: o quadro pode ter no máximo {MAX_PAGINAS} páginas")
    depois = int(num_agente(spec, "depois_de", 0, n, n))   # 0 = antes da primeira
    passo = numero(L.get("h")) + numero(L.get("gap"))
    corte = depois * passo - numero(L.get("gap")) / 2   # mesma conta do editor (insertPageAfter)
    itens = []
    for it in board["items"]:
        if isinstance(it, dict):
            x, y, w, h = caixa(it)
            it = deslocar_y(it, passo * q) if y + h / 2 > corte else it
        itens.append(it)
    L["count"] = n + q
    board["items"], board["layout"] = itens, L
    return {"quadro": None, "paginas": n + q, "paginas_novas": list(range(depois + 1, depois + q + 1)), "itens_criados": []}


# ---- V1 (pacote 1.18): o agente importa PDF ou PowerPoint e vê a página ----
# F4 (26/11/2026): também "<sha1>.webp", ".gif" ou ".bmp", as imagens que o servidor (só com a biblioteca padrão) não
# converte: ficam guardadas como o PDF e a página as converte em PNG ao abrir o quadro
PDF_PENDENTE_OK = re.compile(r"^[0-9a-f]{40}(?:\.(webp|gif|bmp))?\Z")
IMPORTAR_IMAGENS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp")
IMPORTAR_EXTENSOES = (".pdf", ".ppt", ".pptx", *IMPORTAR_IMAGENS)
TIPO_PENDENTE = {None: "application/pdf", "webp": "image/webp", "gif": "image/gif", "bmp": "image/bmp"}


def pasta_pdf_pendente() -> Path:
    return DADOS / "agente-pdf"


def arquivo_pdf_pendente(nome: str) -> Path | None:
    m = PDF_PENDENTE_OK.match(nome or "")
    if not m:
        return None
    return dentro_da_pasta(pasta_pdf_pendente(), nome if m.group(1) else f"{nome}.pdf")


def apagar_pdf_pendente(nome: str) -> bool:
    """Apaga o PDF (ou a imagem) já desenhado pela página, se nenhum quadro ainda o espera."""
    arq = arquivo_pdf_pendente(nome)
    if not arq or not arq.is_file():
        return False
    sha = nome.split(".", 1)[0]
    for q in [*DADOS.glob("*.json"), *(DADOS / "lixeira").glob("*.json")]:   # da lixeira também: restaurar traz o PDF
        try:
            if sha in q.read_text(encoding="utf-8"):
                return False
        except OSError:
            return False
    try:
        arq.unlink()
        return True
    except OSError:
        return False


def limpar_pdfs_pendentes() -> int:
    """Ao abrir: apaga os PDFs do agente que nenhum quadro espera mais (desenhados, ou o quadro foi para a lixeira e
    esvaziado). Os da lixeira contam como esperados: restaurar o quadro traz o PDF de volta."""
    pasta = pasta_pdf_pendente()
    if not pasta.is_dir():
        return 0
    try:
        textos = [q.read_text(encoding="utf-8") for q in [*DADOS.glob("*.json"), *(DADOS / "lixeira").glob("*.json")]]
    except OSError:
        return 0
    n = 0
    for arq in pasta.glob("*.pdf"):
        if not any(arq.stem in t for t in textos):
            with contextlib.suppress(OSError):
                arq.unlink()
                n += 1
    return n


def paginas_pedidas(texto: str, maximo: int = MAX_PAGINAS) -> list | None:
    """"1-5,8" -> [1, 2, 3, 4, 5, 8] (números de página a partir de 1); vazio -> None (todas)."""
    texto = (texto or "").replace(" ", "")
    if not texto:
        return None
    if len(texto) > 400 or not re.fullmatch(r"\d+(-\d+)?(,\d+(-\d+)?)*", texto):
        raise RecusaAgente("paginas: use números e intervalos, como 1-5,8")
    saida = []
    for parte in texto.split(","):
        a, _, b = parte.partition("-")
        a, b = int(a), int(b or a)
        if a < 1 or b < a:
            raise RecusaAgente("paginas: intervalo inválido (" + parte + ")")
        for n in range(a, min(b, maximo) + 1):
            if n not in saida:
                saida.append(n)
        if len(saida) >= maximo:
            break
    return saida[:maximo]


def contar_paginas_pdf(conteudo: bytes) -> int | None:
    """Estimativa sem dependência: o maior /Count de um /Type /Pages. Só serve para o aviso ao agente."""
    achados = [int(m) for m in re.findall(rb"/Type\s*/Pages\b[^>]{0,400}?/Count\s+(\d+)", conteudo[:50_000_000])]
    achados += [int(m) for m in re.findall(rb"/Count\s+(\d+)[^>]{0,400}?/Type\s*/Pages\b", conteudo[:50_000_000])]
    return max(achados) if achados else None


IMAGEM_MAX_MB = 50   # o mesmo da janela (app/js/api.js)


def tipo_da_imagem(dados: bytes) -> str | None:
    """Pela assinatura do começo do arquivo: "png", "jpg", "webp", "gif", "bmp" ou None."""
    if dados[:8] == bytes.fromhex("89504e470d0a1a0a"):
        return "png"
    if dados[:3] == bytes.fromhex("ffd8ff"):
        return "jpg"
    if dados[:4] == b"RIFF" and dados[8:12] == b"WEBP":
        return "webp"
    if dados[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if dados[:2] == b"BM" and len(dados) > 26:
        return "bmp"
    return None


def dimensoes_imagem(dados: bytes) -> tuple[int, int] | None:
    """Largura e altura de um PNG (cabeçalho IHDR) ou JPEG (marcador SOF), sem biblioteca de imagem."""
    if dados[:8] == bytes.fromhex("89504e470d0a1a0a") and dados[12:16] == b"IHDR":
        return int.from_bytes(dados[16:20], "big"), int.from_bytes(dados[20:24], "big")
    if dados[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(dados):
            if dados[i] != 0xFF:
                i += 1
                continue
            marca = dados[i + 1]
            if marca in (0xD8, 0x01) or 0xD0 <= marca <= 0xD7 or marca == 0xFF:
                i += 2 if marca != 0xFF else 1
                continue
            tam = int.from_bytes(dados[i + 2:i + 4], "big")
            if 0xC0 <= marca <= 0xCF and marca not in (0xC4, 0xC8, 0xCC):
                return int.from_bytes(dados[i + 7:i + 9], "big"), int.from_bytes(dados[i + 5:i + 7], "big")
            if tam < 2:
                return None
            i += 2 + tam
    return None


def importar_para_agente(conteudo: bytes, nome: str, quadro: str, titulo: str, paginas: str, pasta: str,
                         cfg: dict) -> dict:
    """O agente manda um .pdf, .ppt ou .pptx. PowerPoint: o mesmo conversor da importação manual monta as páginas no
    servidor. PDF (ou PowerPoint convertido pelo LibreOffice): entra como item pendente; a página desenha com o pdf.js
    quando o professor abre o quadro, como as fórmulas e os gráficos do agente."""
    nome = os.path.basename(str(nome or "").replace("\\", "/"))[:200]
    ext = os.path.splitext(nome)[1].lower()
    if ext not in IMPORTAR_EXTENSOES:
        raise RecusaAgente("importar_arquivo: só arquivos .pdf, .ppt, .pptx ou imagens .png, .jpg, .webp, .gif e .bmp")
    if not conteudo:
        raise RecusaAgente("o arquivo está vazio")
    # F4 (26/11/2026): imagem vira uma página (num quadro novo ou no fim de um quadro com páginas). PNG e JPEG vão direto
    # para a pasta de imagens; WEBP, GIF e BMP ficam guardados como o PDF e a página os converte ao abrir o quadro
    imagem = ext in IMPORTAR_IMAGENS
    imagem_pendente = None
    if imagem:
        if len(conteudo) > IMAGEM_MAX_MB * MB:
            raise RecusaAgente(f"a imagem tem mais de {IMAGEM_MAX_MB} MB")
        esperado = {".png": "png", ".jpg": "jpg", ".jpeg": "jpg"}.get(ext, ext[1:])
        if tipo_da_imagem(conteudo) != esperado:
            raise RecusaAgente(f"o conteúdo não é uma imagem {ext}")
        if (paginas or "").strip():
            raise RecusaAgente("paginas: só vale para PDF e PowerPoint; uma imagem vira uma página")
        if esperado in ("webp", "gif", "bmp"):
            imagem_pendente = esperado
    elif ext == ".pdf":
        if b"%PDF-" not in conteudo[:1024]:
            raise RecusaAgente("o conteúdo não é um PDF (falta a marca %PDF no começo)")
    elif conteudo[:4] != (b"PK\x03\x04" if ext == ".pptx" else bytes.fromhex("d0cf11e0")):
        raise RecusaAgente(f"o conteúdo não é um arquivo {ext} do PowerPoint")
    sel = paginas_pedidas(paginas)
    if quadro:
        if not ID_OK.match(quadro):
            raise RecusaAgente("id de quadro inválido")
        destino = ler_quadro_disco(quadro)
        if not tem_paginas(destino):
            raise RecusaAgente("acrescentar páginas: só em quadro com páginas")
        if quadro in quadros_abertos():
            raise RecusaAgente("Este quadro está aberto no Giz Livre. Feche-o (volte à galeria) para o agente "
                               "acrescentar páginas; criar um quadro novo continua liberado.", 409)
        if cfg["nivel"] < 3 and destino.get("criado_por") != "agente":
            raise RecusaAgente("No nível 2 (Criar quadros novos) o agente só acrescenta páginas nos quadros que ele "
                               "criou. Para outros quadros fechados, o professor escolhe o nível 3 no Giz Livre.", 403)
    pdf = conteudo if ext == ".pdf" or imagem_pendente else None
    slides, largura, altura = None, 0.0, 0.0
    if imagem and not imagem_pendente:
        dim = dimensoes_imagem(conteudo)
        if not dim or not all(1 <= v <= 100_000 for v in dim):
            raise RecusaAgente("não consegui ler o tamanho da imagem")
        try:
            slides, (largura, altura) = [guardar_asset(conteudo)], (float(dim[0]), float(dim[1]))
        except (ValueError, OSError) as e:
            registrar(e)
            raise RecusaAgente("não consegui guardar a imagem", 500)
    elif pdf is None:
        try:
            checar_pptx(conteudo)
        except ValueError as e:
            raise RecusaAgente(str(e))
        if not TRAVA_PPTX.acquire(blocking=False):
            raise RecusaAgente("já há uma conversão de apresentação em andamento; tente de novo daqui a pouco", 429)
        try:
            conv = converter_pptx(conteudo, nome)
        except ValueError as e:
            raise RecusaAgente(str(e))
        except Exception as e:
            registrar(e)
            raise RecusaAgente("O PowerPoint não conseguiu converter o arquivo.", 500)
        finally:
            TRAVA_PPTX.release()
        if conv.get("pdf"):
            pdf = base64.b64decode(conv["pdf"])
        else:
            slides, largura, altura = conv["slides"], float(conv["width"]), float(conv["height"])
            if sel:
                slides = [slides[n - 1] for n in sel if n <= len(slides)]
            if not slides:
                raise RecusaAgente("paginas: nenhuma das páginas pedidas existe na apresentação")
    titulo = re.sub(r"\s+", " ", texto_limpo(titulo or os.path.splitext(nome)[0] or "Importado", 200, "titulo",
                                                 linhas=False)).strip() or "Importado"
    agora = int(time.time() * 1000)
    if imagem and slides is not None:   # a página tem a proporção da imagem, com o lado maior de 1280 (como na janela)
        k = 1280.0 / max(largura, altura)
        w, h = float(round(largura * k)), float(round(altura * k))
    elif slides is not None:
        w, h = 1280.0, round(1280 * altura / largura) if largura > 0 else 720.0
    else:
        w, h = 1280.0, 720.0   # provisório: a página põe o tamanho do PDF quando desenhar

    def itens_dos_slides(L: dict, inicio: int) -> list:
        passo = L["h"] + L["gap"]
        out = []
        for k, src in enumerate(slides):
            f = min(L["w"] / w, L["h"] / h)
            iw, ih = w * f, h * f
            out.append({"id": novo_id_item(), "type": "image", "locked": True, "src": src,
                        "x": (L["w"] - iw) / 2, "y": (inicio + k) * passo + (L["h"] - ih) / 2, "w": iw, "h": ih})
        return out

    def pendente_pdf(L: dict, inicio: int, novo: bool) -> dict:
        sha = hashlib.sha1(pdf).hexdigest()
        pasta_pdf_pendente().mkdir(exist_ok=True)
        arq = dentro_da_pasta(pasta_pdf_pendente(), f"{sha}.{imagem_pendente or 'pdf'}")
        if not arq.is_file():
            gravar_atomico(arq, pdf)
        passo = L["h"] + L["gap"]
        return {"id": novo_id_item(), "type": "pendente", "gera": "pdf", "pdf": sha, "paginas": sel, "modo":
                "novo" if novo else "fim", "nome": nome, "x": 40, "y": inicio * passo + 40, "w": 600, "h": 80,
                **({"imagem": imagem_pendente} if imagem_pendente else {})}

    n_pdf = 1 if imagem_pendente else contar_paginas_pdf(pdf) if pdf is not None else None
    if quadro:
        def acrescentar(board):
            L = dict(board["layout"])
            inicio = int(numero(L.get("count")) or 1)
            if slides is not None:
                if inicio + len(slides) > MAX_PAGINAS:
                    raise RecusaAgente(f"o quadro pode ter no máximo {MAX_PAGINAS} páginas")
                L["count"] = inicio + len(slides)
                board["items"] = [*board["items"], *itens_dos_slides(L, inicio)]
            else:
                board["items"] = [*board["items"], pendente_pdf(L, inicio, False)]
            board["layout"] = L
            return {}
        r = alterar_quadro(quadro, cfg, acrescentar)
        bid = quadro
    else:
        if slides is not None:
            L = {"mode": "pages", "kind": "custom", "w": w, "h": h, "gap": 48, "count": len(slides)}
            itens = itens_dos_slides(L, 0)
        else:
            L = {"mode": "pages", "kind": "s169", "w": 1280, "h": 720, "gap": 48, "count": 1}
            itens = [pendente_pdf(L, 0, True)]
        board = {"version": 2, "title": titulo, "criado_por": "agente", "items": itens, "layout": L,
                 "background": {"color": "#ffffff", "pattern": "none"}, "updated": agora, "_rev": 1}
        p = pasta_do_agente(pasta or "")
        if p:
            board["folder"] = p

        def candidatos():
            while True:
                yield "ag" + format(int(time.time() * 1000), "x") + secrets.token_hex(3)

        with id_publicavel(candidatos()) as bid:
            gravar_atomico(arq_quadro(bid), json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
        r = {"revisao": 1}
    r.update({"quadro": bid, "tipo": "imagem" if imagem else "pptx" if slides is not None else "pdf"})
    if slides is not None:
        r["paginas_importadas"] = len(slides)
    else:
        total = len(sel) if sel else n_pdf
        r["paginas_importadas"] = total
        r["observacao"] = (f"a imagem {imagem_pendente.upper()} ficou guardada no quadro; ela vira página quando o "
                           "professor abrir o quadro no Giz Livre (até lá, ver_pagina mostra só o aviso)"
                           if imagem_pendente else
                           "o PDF ficou guardado no quadro; as páginas são desenhadas quando o professor abrir o "
                           "quadro no Giz Livre (até lá, ver_pagina mostra só o aviso)")
    return r


def pagina_para_agente(bid: str, board: dict, pagina: int) -> dict:
    """A imagem importada da página (o slide ou a página do PDF) e o resumo do que está por cima."""
    if not tem_paginas(board):
        raise RecusaAgente("ver_pagina: só em quadro com páginas")
    L = board["layout"]
    n = int(numero(L.get("count")) or 1)
    if not 1 <= pagina <= n:
        raise RecusaAgente(f"pagina: de 1 a {n}")
    itens = [i for i in board.get("items", []) if isinstance(i, dict) and pagina_de(L, i) + 1 == pagina]
    r = {"quadro": bid, "pagina": pagina, "paginas": n, "titulo": board.get("title") or "Sem título",
         "itens": [resumo_item(i, L) for i in itens[:500]]}
    if any(i.get("type") == "pendente" and i.get("gera") == "pdf" for i in board.get("items", []) if isinstance(i, dict)):
        r["aviso"] = "há um PDF importado pelo agente que ainda não foi desenhado: o professor precisa abrir o quadro"
    fundos = [i for i in itens if i.get("type") == "image" and isinstance(i.get("src"), str)
              and MINI_OK.match(i["src"])]
    if fundos:
        maior = max(fundos, key=lambda i: numero(i.get("w")) * numero(i.get("h")))
        arq = DADOS / "assets" / maior["src"].rsplit("/", 1)[1]
        if arq.is_file() and arq.stat().st_size <= 2 * MB:
            r["imagem"] = {"tipo": "image/png" if arq.suffix == ".png" else "image/jpeg",
                           "base64": base64.b64encode(arq.read_bytes()).decode("ascii")}
        else:
            r["imagem_ausente"] = "a imagem da página passa de 2 MB ou não está mais no computador"
    else:
        r["imagem_ausente"] = "esta página não tem imagem importada (só o que foi escrito por cima)"
    return r


def buscar_formas(busca: str, grupo: str, limite: int) -> list:
    def sem(s):   # sem acento e sem caixa ("agua" acha "Água"), como a busca do catálogo
        return "".join(c for c in unicodedata.normalize("NFD", str(s).lower()) if unicodedata.category(c) != "Mn")

    termos = sem(busca).split()
    achadas = []
    for f in indice()["formas"]:
        if grupo and grupo not in (f["grupo"], f["grupo_nome"]):
            continue
        alvo = sem(f"{f['id']} {f['nome']} {f['secao']} {f['grupo_nome']}")
        if all(t in alvo for t in termos):
            achadas.append({k: f[k] for k in ("id", "nome", "grupo", "secao", "w", "h")})
            if len(achadas) >= limite:
                break
    return achadas


# ---------------- imagens guardadas à parte (slides, PDFs, fotos) ----------------
def guardar_asset(dados: bytes) -> str:
    if dados[:8] == bytes.fromhex("89504e470d0a1a0a"):
        ext = "png"
    elif dados[:3] == bytes.fromhex("ffd8ff"):
        ext = "jpg"
    else:
        raise ValueError("só PNG ou JPEG")
    nome = hashlib.sha1(dados).hexdigest() + "." + ext
    pasta = DADOS / "assets"
    pasta.mkdir(exist_ok=True)
    arq = pasta / nome
    # O nome identifica o conteúdo esperado, mas um arquivo local pode ter sido corrompido.
    if arq.is_file() and hashlib.sha1(arq.read_bytes()).hexdigest() == nome[:40]:
        try:
            os.utime(arq)
        except OSError:
            pass
    else:
        gravar_atomico(arq, dados)
    return "/assets/" + nome


def coletar_assets_orfaos(dias: int = 7) -> None:
    """Apaga imagens de quadros/assets que nenhum quadro (nem a lixeira) usa há mais de `dias` dias."""
    pasta = DADOS / "assets"
    if not pasta.exists():
        return
    try:
        usados = set()
        for arq in list(DADOS.glob("*.json")) + list(LIXEIRA.glob("*.json")):
            try:
                usados.update(re.findall(r"[0-9a-f]{40}\.(?:png|jpg)", arq.read_text(encoding="utf-8", errors="ignore")))
            except OSError:   # quadro que não se leu (OneDrive sem internet, arquivo preso): não dá para saber o que ele usa
                return
        limite = time.time() - dias * 86400
        for a in pasta.iterdir():
            if ASSET_OK.match(a.name) and a.name not in usados and a.stat().st_mtime < limite:
                a.unlink()
    except Exception as e:
        registrar(e)


# ---------------- levar os quadros para outro computador (pacote .zip) ----------
# O pacote é um zip comum: manifesto.json, quadros/<id>.json, quadros/<id>.png (miniatura) e assets/<sha1>.png|jpg.
# Trazer nunca apaga nem sobrescreve: quadro novo entra com o mesmo id (uma segunda importação o reconhece), quadro
# igual é pulado e quadro que mudou entra como cópia, com id novo.
FORMATO_PACOTE = 1
LIMITE_PACOTE = 4096 * MB             # tamanho do arquivo enviado
LIMITE_DESCOMPRIMIDO = 8192 * MB      # soma do que o zip declara por dentro (zip bomba)
MAX_ARQUIVOS_PACOTE = 30000
QUADRO_NO_PACOTE = re.compile(r"quadros/([A-Za-z0-9_-]{1,64})\.json\Z")
ASSET_NO_PACOTE = re.compile(r"assets/([0-9a-f]{40}\.(?:png|jpg))\Z")
SRC_OK = re.compile(r"^(?:data:image/(?:png|jpeg|gif|webp|svg\+xml)[;,]|/assets/[0-9a-f]{40}\.(?:png|jpg)\Z)")


def em_onedrive(pasta: Path) -> bool:
    """A pasta dos quadros está dentro do OneDrive? (a sincronização pode trocar um quadro aberto por fora)"""
    try:
        alvo = pasta.resolve()
    except OSError:
        alvo = pasta
    for var in ("OneDrive", "OneDriveCommercial", "OneDriveConsumer"):
        raiz = os.environ.get(var)
        if raiz:
            try:
                alvo.relative_to(Path(raiz).resolve())
                return True
            except (ValueError, OSError):
                pass
    return any(p.lower().startswith("onedrive") for p in alvo.parts)


def impressao_quadro(board: dict) -> str:
    """Resumo do conteúdo para comparar dois quadros, sem o que muda sem o quadro mudar (revisão, data, posição da tela)."""
    b = {k: v for k, v in board.items() if k not in ("_rev", "updated", "view")}
    return hashlib.sha256(json.dumps(b, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def ids_de_quadro():
    """Ids no mesmo formato do newId() da página (data em base 36 e 5 caracteres sorteados); quem confere se está livre
    é o id_publicavel."""
    while True:
        n, b36 = int(time.time() * 1000), ""
        while n:
            n, r = divmod(n, 36)
            b36 = "0123456789abcdefghijklmnopqrstuvwxyz"[r] + b36
        yield b36 + "".join(secrets.choice("0123456789abcdefghijklmnopqrstuvwxyz") for _ in range(5))


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def item_valido(it) -> bool:
    """Item vindo de fora (pacote de outro PC) com geometria que o desenho consegue usar: números finitos onde o
    desenho lê. Um traço com pts=null derrubava o desenho do quadro (auditoria de 29/10/2026). As mesmas regras estão
    em itemValido(), no app/js/render.js."""
    def nums(p, passo, minimo):
        return isinstance(p, list) and len(p) >= minimo and len(p) % passo == 0 and all(_num(v) for v in p)
    if not isinstance(it, dict) or not isinstance(it.get("type"), str):
        return False
    t = it["type"]
    if t == "stroke":
        return nums(it.get("pts"), 3, 3) and _num(it.get("width")) and it["width"] > 0
    if t == "shape":
        return _num(it.get("width")) and (nums(it.get("pts"), 2, 4) if it.get("kind") == "polygon"
                                          else all(_num(it.get(k)) for k in ("x1", "y1", "x2", "y2")))
    if t == "text":
        return all(_num(it.get(k)) for k in ("x", "y", "w"))
    if t == "notaprof":   # nota do professor (P64 i): invisível, só o texto e a posição da página
        return (isinstance(it.get("texto"), str) and len(it["texto"]) <= 20000
                and all(_num(it.get(k)) for k in ("x", "y", "w", "h")))
    return all(_num(it.get(k)) for k in ("x", "y", "w", "h"))


def quadro_do_pacote(dados: bytes, bid: str = "") -> dict:
    """Valida um quadro vindo de um pacote (que pode ser de outra pessoa) como o PUT valida, e tira imagens de fora."""
    board = json.loads(dados.decode("utf-8"), parse_constant=lambda c: (_ for _ in ()).throw(ValueError("número inválido")))
    if not isinstance(board, dict) or not isinstance(board.get("items"), list):
        raise ValueError("quadro inválido")
    if "trazido_de" in board:
        origem = board["trazido_de"]
        if not (isinstance(origem, dict) and isinstance(origem.get("id"), str)
                and isinstance(origem.get("impressao"), str)):
            # só um metadado (de onde o quadro veio): sai ele, e a aula vem, como com os itens danificados
            del board["trazido_de"]
    itens = []
    for n, it in enumerate(board["items"]):
        if not item_valido(it):
            continue
        if "src" in it and not (isinstance(it["src"], str) and SRC_OK.match(it["src"])):
            continue   # privacidade: nada de imagem com endereço externo (a importação de .lousa faz o mesmo)
        if it.get("type") == "image" and "src" not in it:
            continue
        if not isinstance(it.get("id"), str) or not it["id"]:
            # id fixo (quadro + posição), não sorteado: trazer o mesmo quadro de novo dá o mesmo resultado
            it["id"] = "ag" + hashlib.sha1(f"{bid}:{n}".encode("utf-8")).hexdigest()[:10]
        itens.append(it)
    board["items"] = itens
    if "marcadores" in board:   # de outro computador: só o que tem formato de marcador (P65)
        board["marcadores"] = limpar_marcadores(board["marcadores"])
    L = board.get("layout")
    if L is not None:
        def fin(v, a, b):
            return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and a <= v <= b
        if not isinstance(L, dict) or (L.get("mode") == "pages" and not (
                fin(L.get("w"), 1, 1e5) and fin(L.get("h"), 1, 1e5) and fin(L.get("gap", 0), 0, 1e4) and fin(L.get("count"), 1, 500))):
            raise ValueError("páginas inválidas")
        if L.get("mode") == "pages":
            L["count"] = round(L["count"])
    if not isinstance(board.get("background"), dict):
        board["background"] = {"color": "#ffffff", "pattern": "none"}
    board["title"] = str(board.get("title") or "Sem título")[:200]
    try:   # pastas aninhadas: caminho com parte vazia, "." ou ".." (ou mais de 5 níveis) não entra; o quadro vem sem pasta
        pasta = caminho_pasta(board.get("folder") or "")
    except ValueError:
        pasta = ""
    if pasta:
        board["folder"] = pasta
    else:
        board.pop("folder", None)
    board.pop("_rev", None)
    board.pop("_mkv", None)   # a versão dos marcadores é do arquivo de origem
    json.dumps(board, ensure_ascii=False, allow_nan=False)
    return board


def limpo_igual(atual: dict, bid: str, board: dict) -> bool:
    """O quadro daqui, limpo como o que chega, fica igual? (quadro antigo sem fundo ou sem id de item que já foi e
    voltou entre dois PCs: só a limpeza o diferencia)"""
    try:
        return impressao_quadro(quadro_do_pacote(json.dumps(atual, ensure_ascii=False).encode("utf-8"), bid)) == \
            impressao_quadro(board)
    except (ValueError, TypeError):
        return False


def tamanho_estimado_pacote() -> int:
    total = 0
    for arq in list(DADOS.glob("*.json")) + list(DADOS.glob("*.png")) + list((DADOS / "assets").glob("*")):
        try:
            total += arq.stat().st_size
        except OSError:
            pass
    return total


def montar_pacote(destino) -> dict:
    """Grava em `destino` (arquivo aberto) o zip com todos os quadros, miniaturas e as imagens que eles usam."""
    lista, falhas, usados = [], [], {}   # usados: imagem -> quadros que a usam
    with zipfile.ZipFile(destino, "w") as z:
        for arq in sorted(DADOS.glob("*.json")):
            bid = arq.stem
            if not ID_OK.match(bid):
                continue
            try:
                with trava(bid):
                    dados = arq.read_bytes()
                    mini = arq_quadro(bid, ".png")
                    png = mini.read_bytes() if mini.is_file() else None
                board = json.loads(dados.decode("utf-8"))
                if not isinstance(board, dict):
                    raise ValueError("quadro inválido")
            except (OSError, ValueError) as e:
                # no OneDrive, um quadro "só na nuvem" não abre sem internet: conta no resumo e segue
                falhas.append({"id": bid, "motivo": "não consegui ler o arquivo" if isinstance(e, OSError) else "arquivo danificado"})
                continue
            z.writestr(f"quadros/{bid}.json", dados, zipfile.ZIP_DEFLATED)
            if png:
                z.writestr(f"quadros/{bid}.png", png, zipfile.ZIP_STORED)
            for nome in set(re.findall(r"[0-9a-f]{40}\.(?:png|jpg)", dados.decode("utf-8", "ignore"))):
                usados.setdefault(nome, []).append(bid)
            lista.append({"id": bid, "title": str(board.get("title") or "Sem título")[:200],
                          "folder": nome_pasta(board.get("folder")), "impressao": impressao_quadro(board)})
        imagens, faltando = 0, {}
        for nome in sorted(usados):
            a = DADOS / "assets" / nome
            if not (ASSET_OK.match(nome) and a.is_file()):
                # o quadro aponta para uma imagem que não está na pasta (auditoria de 29/10/2026: antes, o resumo
                # dizia sucesso): o quadro vai assim mesmo, e a falta aparece no resumo, por quadro
                for bid in usados[nome]:
                    faltando[bid] = faltando.get(bid, 0) + 1
                continue
            try:
                z.write(a, f"assets/{nome}", zipfile.ZIP_STORED)   # PNG e JPG já vêm comprimidos
                imagens += 1
            except OSError:
                falhas.append({"id": nome, "motivo": "não consegui ler a imagem"})
        titulos = {q["id"]: q["title"] for q in lista}
        for bid, n in sorted(faltando.items()):
            falhas.append({"id": bid, "titulo": titulos.get(bid, bid), "motivo": f"falta(m) {n} imagem(ns) deste quadro na pasta do Giz Livre: ele foi sem ela(s)"})
        z.writestr("manifesto.json", json.dumps({
            "formato": FORMATO_PACOTE, "programa": "Giz Livre", "versao": VERSAO,
            "criado": time.strftime("%Y-%m-%dT%H:%M:%S"), "quadros": lista}, ensure_ascii=False, indent=1), zipfile.ZIP_DEFLATED)
    return {"quadros": len(lista), "imagens": imagens, "falhas": falhas}


def trazer_pacote(arquivo) -> dict:
    """Junta os quadros de um pacote aos que já existem, sem apagar nem sobrescrever nada; devolve o resumo."""
    try:
        z = zipfile.ZipFile(arquivo)
    except (zipfile.BadZipFile, OSError):
        raise ValueError("Este arquivo não é um pacote de quadros do Giz Livre.")
    with z:
        infos = z.infolist()
        if len(infos) > MAX_ARQUIVOS_PACOTE or sum(i.file_size for i in infos) > LIMITE_DESCOMPRIMIDO:
            raise ValueError("O pacote é grande demais ou está danificado; nada foi trazido.")
        if len({i.filename for i in infos}) != len(infos):
            raise ValueError("O pacote contém nomes de arquivo duplicados; nada foi trazido.")
        porNome = {i.filename: i for i in infos}

        def ler(info, limite):
            if info.file_size > limite:
                raise ValueError("arquivo grande demais")
            with z.open(info) as f:
                dados = f.read(limite + 1)
            if len(dados) > limite:   # não confia no tamanho declarado
                raise ValueError("arquivo grande demais")
            return dados

        try:
            manifesto = json.loads(ler(porNome["manifesto.json"], 5 * MB).decode("utf-8"))
            formato = manifesto.get("formato")
        except (KeyError, ValueError, AttributeError, zipfile.BadZipFile):
            raise ValueError("Este arquivo não é um pacote de quadros do Giz Livre.")
        if type(formato) is not int or formato < 1:
            raise ValueError("Este arquivo não é um pacote de quadros do Giz Livre.")
        if formato > FORMATO_PACOTE:
            raise ValueError("Este pacote foi feito por uma versão mais nova do Giz Livre. Atualize o programa e tente de novo.")
        livre = shutil.disk_usage(DADOS).free
        if sum(i.file_size for i in infos) + 50 * MB > livre:
            raise ValueError("Não há espaço suficiente no disco para trazer este pacote.")

        r = {"trazidos": 0, "iguais": 0, "copias": 0, "imagens": 0, "falhas": []}
        # 1) imagens primeiro: um quadro nunca fica apontando para imagem que ainda não chegou
        for nome, info in porNome.items():
            m = ASSET_NO_PACOTE.match(nome)
            if not m:
                continue
            try:
                dados = ler(info, LIMITES["assets"])
                if hashlib.sha1(dados).hexdigest() != m.group(1)[:40]:
                    raise ValueError("imagem não confere")
                existia = (DADOS / "assets" / m.group(1)).exists()
                if guardar_asset(dados) != "/assets/" + m.group(1):   # confere também o tipo (PNG ou JPEG)
                    raise ValueError("imagem não confere")
                r["imagens"] += 0 if existia else 1
            except (ValueError, OSError, zipfile.BadZipFile):
                r["falhas"].append({"id": m.group(1), "motivo": "imagem danificada"})
        # 2) quadros
        titulos = {q["title"] for q in listar_quadros()}
        # cópias feitas em importações anteriores: trazer o mesmo pacote de novo não cria outra cópia
        origens = set()
        for arq in DADOS.glob("*.json"):
            try:
                t = json.loads(arq.read_text(encoding="utf-8")).get("trazido_de")
                # Arquivos de versões antigas podem ter recebido metadados sem validação.
                if isinstance(t, dict) and isinstance(t.get("id"), str) and isinstance(t.get("impressao"), str):
                    origens.add((t["id"], t["impressao"]))
            except (OSError, ValueError, AttributeError):
                pass
        hoje = time.strftime("%d/%m")
        for nome, info in porNome.items():
            m = QUADRO_NO_PACOTE.match(nome)
            if not m or not ID_OK.match(m.group(1)):
                continue
            bid = m.group(1)
            try:
                dados = ler(info, LIMITES["boards"])
                board = quadro_do_pacote(dados, bid)
                # compara pelo que veio no pacote (o arquivo do outro PC), não pela versão limpa, que ganha fundo e ids
                original = impressao_quadro(json.loads(dados.decode("utf-8")))
            except (ValueError, UnicodeDecodeError, zipfile.BadZipFile):
                r["falhas"].append({"id": bid, "motivo": "quadro danificado"})
                continue
            fora = len(json.loads(dados.decode("utf-8")).get("items") or []) - len(board["items"])
            if fora > 0:
                r["falhas"].append({"id": bid, "titulo": board["title"], "motivo": f"{fora} item(ns) danificado(s) ou com "
                                    "imagem de fora da internet ficaram de fora; o resto do quadro veio"})
            # imagens que o quadro usa e que nem vieram no pacote nem já estavam aqui: o quadro vem, e a falta é avisada
            refs = set(re.findall(r"[0-9a-f]{40}\.(?:png|jpg)", dados.decode("utf-8", "ignore")))
            sem = [n for n in refs if not (DADOS / "assets" / n).is_file()]
            if sem:
                r["falhas"].append({"id": bid, "titulo": board.get("title") or bid, "motivo": f"falta(m) {len(sem)} imagem(ns) deste quadro no pacote: ele veio sem ela(s)"})
            png = None
            mini = porNome.get(f"quadros/{bid}.png")
            if mini:
                try:
                    png = ler(mini, LIMITES["thumbs"])
                    if png[:8] != bytes.fromhex("89504e470d0a1a0a"):
                        png = None
                except (ValueError, zipfile.BadZipFile):
                    png = None
            titulo = board["title"]
            board["updated"] = int(numero(board.get("updated")) or time.time() * 1000)
            # revisão 1, como o quadro criado pela página ou pelo agente: na 0, um PUT de criação no mesmo id passava
            # pela conferência de revisão e gravava por cima (provas da 1.16.0, defeito A)
            board["_rev"] = 1
            try:
                with trava(bid):
                    arq = arq_quadro(bid)
                    if arq.exists():
                        try:
                            atual = json.loads(arq.read_text(encoding="utf-8"))
                        except (OSError, ValueError):
                            atual = None
                        if isinstance(atual, dict) and (impressao_quadro(atual) in (original, impressao_quadro(board))
                                                        or limpo_igual(atual, bid, board)):
                            r["iguais"] += 1
                            continue
                        destino = None   # mesmo id, conteúdo diferente: vira cópia
                    elif not avulsa_resolvida(arq_quadro(bid, ".png")):
                        destino = None   # uma avulsa que não sai viraria a prévia deste quadro: vai como cópia
                    else:
                        destino = bid
                        if titulo in titulos:
                            board["title"] = titulo[:200 - len(" (trazido)")] + " (trazido)"
                        gravar_atomico(arq, json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
                        if png:
                            gravar_miniatura(bid, png, board)
                if destino is None and (bid, original) in origens:
                    r["iguais"] += 1
                    continue
                if destino is None:
                    board["trazido_de"] = {"id": bid, "impressao": original}
                    origens.add((bid, original))
                    sufixo = f" (trazido em {hoje})"
                    board["title"] = titulo[:200 - len(sufixo)] + sufixo
                    with id_publicavel(ids_de_quadro()) as novo:
                        gravar_atomico(arq_quadro(novo), json.dumps(board, ensure_ascii=False, allow_nan=False).encode("utf-8"))
                        if png:
                            gravar_miniatura(novo, png, board)
                    r["copias"] += 1
                else:
                    r["trazidos"] += 1
                titulos.add(board["title"])
            except OSError as e:
                registrar(e)
                r["falhas"].append({"id": bid, "motivo": "não consegui gravar"})
        return r


def abrir_pasta(pasta: Path) -> None:
    if WINDOWS:
        os.startfile(str(pasta))   # noqa: S606 (pasta do próprio programa, nunca vinda do pedido)
    else:
        subprocess.Popen(["open" if MAC else "xdg-open", str(pasta)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


# ---------------- PowerPoint → imagens (COM, sem dependências) ----------------
SCRIPT_PPTX = r"""
param([string]$arq, [string]$saida, [int]$largura)
$ErrorActionPreference = 'Stop'
$app = New-Object -ComObject PowerPoint.Application
$app.AutomationSecurity = 3   # msoAutomationSecurityForceDisable: nunca roda macros
$abertas = $app.Presentations.Count
try {
  $p = $app.Presentations.Open($arq, -1, 0, 0)   # somente leitura, sem janela
  $sw = $p.PageSetup.SlideWidth; $sh = $p.PageSetup.SlideHeight
  $altura = [int][Math]::Round($largura * $sh / $sw)
  $i = 0
  foreach ($s in $p.Slides) { $i++; $s.Export((Join-Path $saida ('s{0:D3}.png' -f $i)), 'PNG', $largura, $altura) }
  $p.Close()
  Write-Output ("{0};{1};{2}" -f $sw, $sh, $i)
} finally {
  if ($abertas -eq 0 -and $app.Presentations.Count -eq 0) { $app.Quit() }
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($app)
}
"""


def powerpoint_rodando() -> bool:
    if not WINDOWS:
        return False
    r = subprocess.run(["tasklist", "/FI", "IMAGENAME eq POWERPNT.EXE", "/NH"], capture_output=True, text=True,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return "POWERPNT" in (r.stdout or "").upper()


def tem_powerpoint() -> bool:
    if not WINDOWS:
        return False
    try:
        import winreg
        winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, r"PowerPoint.Application")
        return True
    except Exception:
        return False


def checar_pptx(conteudo: bytes) -> str:
    """Aceita PowerPoint (.pptx/.ppsx/.potx e o antigo .ppt/.pps), apresentação ODF (.odp/.otp) e Keynote (.key);
    recusa os formatos com macros. Devolve a extensão a usar na conversão."""
    import io
    import zipfile
    if conteudo[:4] == bytes.fromhex("d0cf11e0"):
        return ".ppt"   # PowerPoint 97-2003 (o conversor abre com as macros desligadas); com senha, a conversão avisa
    if conteudo[:4] != b"PK\x03\x04":
        raise ValueError("Isto não parece uma apresentação (.pptx, .ppt, .odp ou .key).")
    try:
        with zipfile.ZipFile(io.BytesIO(conteudo)) as z:
            nomes = [n.lower() for n in z.namelist()]
            # zip-bomba (auditoria de 29/10/2026): o conversor descompacta tudo. Uma apresentação de verdade é quase
            # toda imagem já comprimida; nas 400 do PC do professor a maior razão foi 20x (só texto, poucos MB) e o maior
            # total, 205 MB. Recusa acima de 1,5 GB, ou acima de 100 MB com mais de 50x o tamanho do arquivo
            infos = z.infolist()
            total = sum(i.file_size for i in infos)
            if len(infos) > 20000 or total > PPTX_DESCOMPACTADO_MAX or (total > 100 * MB and total > 50 * len(conteudo)):
                raise ValueError("Esta apresentação descompactada ficaria grande demais (arquivo danificado ou "
                                 "preparado para travar o computador). Salve de novo no PowerPoint e importe outra vez.")

            def ler(nome: str) -> bytes:
                if z.getinfo(nome).file_size > 2 * 1024 * 1024:
                    raise ValueError("O arquivo da apresentação está corrompido.")
                return z.read(nome)

            # apresentação aberta (LibreOffice/OpenOffice): o PowerPoint e o LibreOffice abrem
            if "mimetype" in nomes and b"opendocument.presentation" in ler("mimetype"):
                if any(n.startswith(("basic/", "scripts/")) for n in nomes):
                    raise ValueError("Apresentações com macros não são aceitas. Salve sem macros e importe de novo.")
                return ".odp"
            # Keynote (Mac): só o LibreOffice converte
            if any(n.startswith("index/") and n.endswith(".iwa") for n in nomes) or "index.zip" in nomes:
                return ".key"
            tipos = ler("[Content_Types].xml").decode("utf-8", "replace").lower()
    except ValueError:
        raise
    except Exception:
        raise ValueError("O arquivo da apresentação está corrompido.")
    if any("vbaproject" in n for n in nomes) or "macroenabled" in tipos:
        raise ValueError("Apresentações com macros (.pptm) não são aceitas. Salve como .pptx.")
    if "slideshow.main" in tipos:
        return ".ppsx"
    return ".potx" if "template.main" in tipos else ".pptx"


def info_slides(conteudo: bytes, ext: str) -> dict:
    """Do .pptx (um zip): total de slides na ordem da apresentação e quais estão ocultos ou têm vídeo (números a partir
    de 1). Formatos sem essa leitura (.ppt, .odp, .key) devolvem {}; um arquivo estranho também, sem quebrar a importação."""
    import io
    import posixpath
    import zipfile
    if ext not in (".pptx", ".ppsx", ".potx"):
        return {}
    try:
        with zipfile.ZipFile(io.BytesIO(conteudo)) as z:
            def ler(nome: str) -> str:
                if z.getinfo(nome).file_size > 8 * 1024 * 1024:
                    raise ValueError
                return z.read(nome).decode("utf-8", "replace")
            rels = dict(re.findall(r'<Relationship[^>]*?Id="([^"]+)"[^>]*?Target="([^"]+)"', ler("ppt/_rels/presentation.xml.rels")))
            rels.update({i: t for t, i in re.findall(r'<Relationship[^>]*?Target="([^"]+)"[^>]*?Id="([^"]+)"',
                                                      ler("ppt/_rels/presentation.xml.rels"))})
            lista = re.search(r"<p:sldIdLst>(.*?)</p:sldIdLst>", ler("ppt/presentation.xml"), re.S)
            ids = re.findall(r'<p:sldId\b[^>]*?r:id="([^"]+)"', lista.group(1)) if lista else []
            ocultos, videos = [], []
            for n, rid in enumerate(ids, 1):
                alvo = posixpath.normpath(posixpath.join("ppt", rels[rid].lstrip("/").removeprefix("ppt/")))
                xml = ler(alvo)
                if re.search(r'<p:sld\b[^>]*\bshow="(0|false)"', xml):
                    ocultos.append(n)
                pasta, arq = posixpath.split(alvo)
                rel_slide = posixpath.join(pasta, "_rels", arq + ".rels")
                srels = ler(rel_slide) if rel_slide in z.namelist() else ""
                if "videoFile" in xml or re.search(r'relationships/video"|\.(mp4|m4v|mov|wmv|avi|mpe?g|webm)"', srels, re.I):
                    videos.append(n)
            return {"total": len(ids), "ocultos": ocultos, "videos": videos}
    except Exception:
        return {}


# conversão em andamento (uma por vez, pela TRAVA_PPTX): a página consulta o andamento e pode cancelar
CONVERSAO: dict = {}


def limite_conversao(conteudo: bytes, total: int) -> int:
    """Tempo máximo da conversão, proporcional ao deck (o LibreOffice leva minutos em decks grandes), entre 3 e 30 min."""
    return int(min(1800, 180 + 3 * total + 2 * len(conteudo) / (1024 * 1024)))


def rodar_conversao(cmd: list, limite: int, texto: bool = False):
    """Roda o conversor podendo ser cancelado pela página. Devolve (código, saída, erro); TimeoutError se passar do
    limite; InterruptedError se o professor cancelar."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=texto,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    CONVERSAO["proc"] = proc
    fim = time.time() + limite
    try:
        while True:
            try:
                out, err = proc.communicate(timeout=1)
                break
            except subprocess.TimeoutExpired:
                if CONVERSAO.get("cancelada") or time.time() > fim:
                    proc.kill()
                    proc.communicate()
                    if CONVERSAO.get("cancelada"):
                        raise InterruptedError("Importação cancelada.")
                    raise TimeoutError
    finally:
        CONVERSAO["proc"] = None
    return proc.returncode, out, err


def registrar(e: Exception) -> None:
    if sys.stderr:
        print(f"[Lousa] {type(e).__name__}: {e}", file=sys.stderr)
    diario(f"erro: {type(e).__name__}: {e}")


DIARIO_MAX = 400                     # linhas guardadas no giz-livre.log (as mais recentes)
TRAVA_DIARIO = threading.Lock()


def diario(msg: str) -> None:
    """Uma linha com data e hora em giz-livre.log, ao lado da pasta dos quadros (Documentos\\Giz Livre). O executável
    não tem console: sem isto, um encerramento inesperado não deixa pista (relato do professor, 28/10/2026: o programa
    fechou depois de uma queda de energia, sem internet). Nunca derruba o programa."""
    if os.environ.get("GIZ_SEM_DIARIO"):   # os testes automáticos não escrevem na pasta real
        return
    try:
        arq = DADOS.parent / "giz-livre.log"
        linha = time.strftime("%Y-%m-%d %H:%M:%S") + f"  {msg}"
        with TRAVA_DIARIO:
            arq.parent.mkdir(parents=True, exist_ok=True)
            antigas = arq.read_text(encoding="utf-8", errors="replace").splitlines() if arq.exists() else []
            novas = (antigas + [linha])[-DIARIO_MAX:]
            arq.write_text("\n".join(novas) + "\n", encoding="utf-8")
    except Exception:
        pass


def achar_libreoffice() -> str | None:
    for nome in ("soffice", "libreoffice"):
        caminho = shutil.which(nome)
        if caminho:
            return caminho
    for c in (os.path.expandvars(r"%ProgramFiles%\LibreOffice\program\soffice.exe"),
              os.path.expandvars(r"%ProgramFiles(x86)%\LibreOffice\program\soffice.exe"),
              "/Applications/LibreOffice.app/Contents/MacOS/soffice"):
        if os.path.exists(c):
            return c
    return None


def converter_pptx_libreoffice(conteudo: bytes, ext: str, total: int = 0) -> bytes:
    """PowerPoint -> PDF pelo LibreOffice (Linux, Mac ou Windows sem PowerPoint). A interface lê o PDF com o pdf.js."""
    soffice = achar_libreoffice()
    CONVERSAO.update(por="libreoffice")
    with tempfile.TemporaryDirectory(prefix="giz-pptx-", ignore_cleanup_errors=True) as tmp:
        arq = Path(tmp) / ("apresentacao" + ext)
        arq.write_bytes(conteudo)
        perfil = (Path(tmp) / "perfil").as_uri()   # perfil próprio: não conflita com um LibreOffice aberto
        try:
            cod, out, err = rodar_conversao([soffice, "--headless", "--norestore", "--nolockcheck",
                                             f"-env:UserInstallation={perfil}", "--convert-to", "pdf", "--outdir", tmp,
                                             str(arq)], limite_conversao(conteudo, total))
        except TimeoutError:
            raise ValueError("O LibreOffice demorou demais para converter. Salve como PDF e importe o PDF.")
        pdf = Path(tmp) / "apresentacao.pdf"
        if cod != 0 or not pdf.exists():
            raise RuntimeError((err or out).decode("utf-8", "replace")[-300:])
        return pdf.read_bytes()


def converter_pptx(conteudo: bytes, nome: str = "", largura: int = 1920) -> dict:
    ext = checar_pptx(conteudo)
    info = info_slides(conteudo, ext)
    CONVERSAO.clear()
    CONVERSAO.update(inicio=time.time(), total=info.get("total", 0), feitos=None, por=None, cancelada=False)
    try:
        return converter_pptx_em(conteudo, ext, info, largura)
    except InterruptedError as e:
        raise ValueError(str(e))
    finally:
        CONVERSAO.clear()


def converter_pptx_em(conteudo: bytes, ext: str, info: dict, largura: int) -> dict:
    if ext == ".key":
        if not achar_libreoffice():
            raise ValueError("Para abrir Keynote é preciso ter o LibreOffice (gratuito) instalado. "
                             "Outra saída: exporte do Keynote como PDF ou PowerPoint e importe esse arquivo.")
        return {"pdf": base64.b64encode(converter_pptx_libreoffice(conteudo, ext)).decode("ascii"), "info": info}
    if not tem_powerpoint():
        if achar_libreoffice():
            pdf = converter_pptx_libreoffice(conteudo, ext, info.get("total", 0))
            return {"pdf": base64.b64encode(pdf).decode("ascii"), "info": info}
        raise ValueError("Para abrir PowerPoint é preciso ter o PowerPoint ou o LibreOffice (gratuito) instalado. "
                         "Outra saída: salve os slides como PDF e importe o PDF.")
    with tempfile.TemporaryDirectory(prefix="lousa-pptx-", ignore_cleanup_errors=True) as tmp:
        arq = Path(tmp) / ("apresentacao" + ext)
        arq.write_bytes(conteudo)
        script = Path(tmp) / "exportar.ps1"
        script.write_text(SCRIPT_PPTX, encoding="utf-8-sig")
        saida = Path(tmp) / "slides"
        saida.mkdir()
        # o arquivo veio de fora: marca como "baixado da internet" para o Office tratá-lo com cautela
        try:
            with open(str(arq) + ":Zone.Identifier", "w") as z:
                z.write("[ZoneTransfer]\nZoneId=3\n")
        except OSError:
            pass
        antes = powerpoint_rodando()
        CONVERSAO.update(por="powerpoint", feitos=saida)
        try:
            cod, out, err = rodar_conversao(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                                             str(script), str(arq), str(saida), str(largura)],
                                            limite_conversao(conteudo, info.get("total", 0)), texto=True)
        except (TimeoutError, InterruptedError) as e:
            if not antes:   # só encerra o PowerPoint se fomos nós que o abrimos
                subprocess.run(["taskkill", "/IM", "POWERPNT.EXE", "/F"], capture_output=True,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if isinstance(e, InterruptedError):
                raise
            raise ValueError("O PowerPoint demorou demais (o arquivo pode pedir senha ou reparo). Salve como PDF e importe o PDF.")
        if cod != 0:
            raise RuntimeError((err or out).strip()[-400:])
        sw, sh, _ = out.strip().splitlines()[-1].split(";")
        slides = [guardar_asset(png.read_bytes()) for png in sorted(saida.glob("s*.png"))]
        return {"width": float(sw.replace(",", ".")), "height": float(sh.replace(",", ".")), "slides": slides, "info": info}


# ---------------- escrita à mão → texto (reconhecedor do Windows, offline) ----------------
SCRIPT_OCR = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.UI.Input.Inking.InkStrokeContainer, Windows.UI.Input.Inking, ContentType=WindowsRuntime]
[void][Windows.UI.Input.Inking.InkRecognizerContainer, Windows.UI.Input.Inking, ContentType=WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, [Type]$tipo) { $t = $asTask.MakeGenericMethod($tipo).Invoke($null, @($op)); [void]$t.Wait(-1); $t.Result }
$dados = [Console]::In.ReadToEnd() | ConvertFrom-Json
$builder = New-Object Windows.UI.Input.Inking.InkStrokeBuilder
$cont = New-Object Windows.UI.Input.Inking.InkStrokeContainer
foreach ($tr in $dados.strokes) {
  $pts = New-Object 'System.Collections.Generic.List[Windows.UI.Input.Inking.InkPoint]'
  for ($i = 0; $i + 1 -lt $tr.Count; $i += 2) {
    $pts.Add((New-Object Windows.UI.Input.Inking.InkPoint((New-Object Windows.Foundation.Point([double]$tr[$i], [double]$tr[$i + 1])), 0.5)))
  }
  if ($pts.Count -gt 0) { $cont.AddStroke($builder.CreateStrokeFromInkPoints($pts, [System.Numerics.Matrix3x2]::Identity)) }
}
$rc = New-Object Windows.UI.Input.Inking.InkRecognizerContainer
$todos = @($rc.GetRecognizers())
$pt = $todos | Where-Object { $_.Name -match 'Portugu' -and $_.Name -match 'Bra[sz]il' } | Select-Object -First 1
if (-not $pt) { $pt = $todos | Where-Object { $_.Name -match 'Portugu' } | Select-Object -First 1 }
if ($pt) { $rc.SetDefaultRecognizer($pt) }
$res = Await ($rc.RecognizeAsync($cont, [Windows.UI.Input.Inking.InkRecognitionTarget]::All)) ([System.Collections.Generic.IReadOnlyList[Windows.UI.Input.Inking.InkRecognitionResult]])
$saida = @()
foreach ($r in $res) { $saida += ,@($r.GetTextCandidates()) }
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
ConvertTo-Json -Compress -Depth 4 @{ palavras = $saida }
"""


def rodar_powershell(script: str, timeout: int, entrada: bytes | None = None):
    """Roda o script no próprio comando (-EncodedCommand), sem arquivo: o .ps1 numa pasta lousa-ocr-* da %TEMP%
    ficava para trás quando o programa era fechado no meio (uma por abertura, pela detecção do reconhecedor)."""
    codificado = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    return subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                           "-EncodedCommand", codificado], input=entrada, capture_output=True, timeout=timeout,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def reconhecer_escrita(strokes: list) -> list:
    if not WINDOWS:
        raise ValueError("A conversão de escrita em texto usa o reconhecedor do Windows e não existe neste sistema.")
    # os traços vão pela entrada padrão: só números, em ASCII
    tracos = json.dumps({"strokes": [[round(float(v), 1) for v in tr] for tr in strokes]}).encode("ascii")
    r = rodar_powershell(SCRIPT_OCR, 60, tracos)
    saida = r.stdout.decode("utf-8", "replace").strip()
    if r.returncode != 0 or not saida:
        raise RuntimeError(r.stderr.decode("utf-8", "replace").strip()[-300:])
    palavras = json.loads(saida.splitlines()[-1]).get("palavras") or []
    # o ConvertTo-Json do PowerShell 5 achata listas de um item: normaliza para [[...], ...]
    return [p if isinstance(p, list) else [p] for p in palavras]


# Há reconhecedor instalado? De qual idioma? Confere uma vez por execução, em segundo plano (o PowerShell leva ~1 s),
# para o botão Escrita→texto sumir quando não vai funcionar e a página avisar o que instalar.
INSTALAR_ESCRITA = ("Para reconhecer escrita em português, instale o reconhecimento de escrita do idioma Português (Brasil): "
                    "Configurações do Windows → Hora e idioma → Idioma e região → Português (Brasil) → Opções de idioma → Manuscrito.")
SCRIPT_RECONHECEDORES = r"""
$ErrorActionPreference = 'Stop'
[void][Windows.UI.Input.Inking.InkRecognizerContainer, Windows.UI.Input.Inking, ContentType=WindowsRuntime]
$rc = New-Object Windows.UI.Input.Inking.InkRecognizerContainer
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
ConvertTo-Json -Compress @{ nomes = @($rc.GetRecognizers() | ForEach-Object { $_.Name }) }
"""
OCR_ESTADO: dict = {"conferido": not WINDOWS, "nomes": None}
TRAVA_DETECCAO = threading.Lock()


def listar_reconhecedores() -> list:
    """Nomes dos reconhecedores de escrita do Windows (vazio se não houver nenhum)."""
    r = rodar_powershell(SCRIPT_RECONHECEDORES, 30)
    saida = r.stdout.decode("utf-8", "replace").strip()
    if r.returncode != 0 or not saida:
        return []   # sem WinRT de escrita ou sem PowerShell: para o programa, dá no mesmo que não ter reconhecedor
    nomes = json.loads(saida.splitlines()[-1]).get("nomes") or []
    return [str(n) for n in (nomes if isinstance(nomes, list) else [nomes])]


def idioma_reconhecedor(nomes: list):
    """'pt-BR' se houver o de Português (Brasil); senão o idioma (como o Windows escreve) do que será usado; None se nenhum."""
    if not nomes:
        return None
    if any(re.search(r"portugu", n, re.I) and re.search(r"bra[sz]il", n, re.I) for n in nomes):
        return "pt-BR"
    nome = next((n for n in nomes if re.search(r"portugu", n, re.I)), nomes[0])
    m = re.search(r"\bpara (?:o |a )?(.+)$", nome) or re.search(r"Microsoft (.+?) Handwriting", nome, re.I)
    return (m.group(1) if m else nome).strip()


def detectar_reconhecedor() -> None:
    if not WINDOWS or not TRAVA_DETECCAO.acquire(blocking=False):
        return
    try:
        if OCR_ESTADO["conferido"]:
            return
        try:
            OCR_ESTADO["nomes"] = listar_reconhecedores()
        except subprocess.TimeoutExpired:
            OCR_ESTADO["nomes"] = None   # não deu para saber: o botão continua (como antes) e o erro, se vier, explica
        except Exception as e:
            registrar(e)
            OCR_ESTADO["nomes"] = None
        OCR_ESTADO["conferido"] = True
    finally:
        TRAVA_DETECCAO.release()


def info_ocr() -> dict:
    """Campos da escrita→texto em /api/info. Enquanto confere, mantém o botão (ocr: True no Windows) e avisa com ocr_conferido."""
    if not OCR_ESTADO["conferido"] and not TRAVA_DETECCAO.locked():
        threading.Thread(target=detectar_reconhecedor, daemon=True).start()
    nomes = OCR_ESTADO["nomes"]
    if not WINDOWS:
        return {"ocr": False, "ocr_idioma": None, "ocr_conferido": True}
    if not OCR_ESTADO["conferido"] or nomes is None:
        return {"ocr": True, "ocr_idioma": None, "ocr_conferido": OCR_ESTADO["conferido"]}
    return {"ocr": bool(nomes), "ocr_idioma": idioma_reconhecedor(nomes), "ocr_conferido": True}


# ---------------- PDF a partir de imagens JPEG (uma por página) ----------------
def montar_pdf(paginas: list) -> bytes:
    """paginas: [{w, h (pontos), jpeg (dataURL), pw, ph (pixels)}]"""
    dimensoes = []
    for pg in paginas:
        try:
            valores = [pg[k] for k in ("w", "h", "pw", "ph")]
            if any(isinstance(v, bool) for v in valores):
                raise ValueError
            w, h, pw, ph = map(float, valores)
            if not all(math.isfinite(v) and 0 < v <= 100000 for v in (w, h, pw, ph)):
                raise ValueError
            if not pw.is_integer() or not ph.is_integer():
                raise ValueError
        except (KeyError, TypeError, ValueError, OverflowError):
            raise ValueError("dimensões de página inválidas: devem ser positivas e finitas, até 100000; pixels inteiros")
        dimensoes.append((w, h, int(pw), int(ph)))
    objs: list[bytes] = []

    def novo(conteudo: bytes) -> int:
        objs.append(conteudo)
        return len(objs)

    kids = []
    novo(b"")  # 1: catálogo (preenchido no fim)
    novo(b"")  # 2: árvore de páginas
    for pg, (w, h, pw, ph) in zip(paginas, dimensoes):
        jpg = base64.b64decode(pg["jpeg"].split(",", 1)[1])
        img = novo(b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB "
                   b"/BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n" % (pw, ph, len(jpg)) + jpg + b"\nendstream")
        cmd = b"q %.2f 0 0 %.2f 0 0 cm /Im0 Do Q" % (w, h)
        cont = novo(b"<< /Length %d >>\nstream\n" % len(cmd) + cmd + b"\nendstream")
        kids.append(novo(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %.2f %.2f] /Resources << /XObject << /Im0 %d 0 R >> >> "
                         b"/Contents %d 0 R >>" % (w, h, img, cont)))
    objs[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objs[1] = b"<< /Type /Pages /Kids [" + b" ".join(b"%d 0 R" % k for k in kids) + b"] /Count %d >>" % len(kids)
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    pos = []
    for n, o in enumerate(objs, 1):
        pos.append(len(out))
        out += b"%d 0 obj\n" % n + o + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    for p in pos:
        out += b"%010d 00000 n \n" % p
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    return bytes(out)


# ---------------- inicialização ----------------
def info_rodando(porta: int):
    try:
        with socket.create_connection(("127.0.0.1", porta), timeout=0.3):
            pass
    except OSError:
        return None
    try:
        import urllib.request
        req = urllib.request.Request(f"http://127.0.0.1:{porta}/api/info", headers={"Host": f"127.0.0.1:{porta}"})
        with urllib.request.urlopen(req, timeout=1) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        pass
    try:   # versão anterior à 1.0 (sem /api/info): /api/boards devolve uma lista
        with urllib.request.urlopen(f"http://127.0.0.1:{porta}/api/boards", timeout=1) as r:
            if isinstance(json.loads(r.read().decode("utf-8")), list):
                return {"lousa_antiga": True}
    except Exception:
        pass
    return {"desconhecido": True}


def pedir_saida(porta: int, info: dict) -> bool:
    """Fecha outro Giz Livre que esteja na porta. Devolve True se a porta ficou livre."""
    import urllib.request
    token = info.get("token") if isinstance(info, dict) else None
    if token:   # versão 1.0 ou mais nova: pede para sair educadamente
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{porta}/api/sair", data=b"{}", method="POST",
                                         headers={"X-Lousa": token, "Content-Type": "application/json"})
            urllib.request.urlopen(req, timeout=2).read()
        except Exception:
            pass
        for _ in range(30):
            if info_rodando(porta) is None:
                return True
            time.sleep(0.1)
    # versão antiga (sem /api/sair): só encerra o processo se for mesmo um Giz Livre e o professor concordar
    if not (info.get("lousa_antiga") or token):
        return False
    if not WINDOWS:
        return False
    if not confirmar(f"Há outra cópia do Giz Livre aberta (porta {porta}). Fechá-la para abrir esta?"):
        return False
    ps = (f"$c = Get-NetTCPConnection -LocalPort {porta} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; "
          "if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; "
          "if ($p -and $p.ProcessName -match '^(python|pythonw|GizLivre|GizLivre)$') { Stop-Process -Id $p.Id -Force } }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], capture_output=True, timeout=20,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    for _ in range(30):
        if info_rodando(porta) is None:
            return True
        time.sleep(0.1)
    return False


def confirmar(msg: str) -> bool:
    try:
        import ctypes
        return ctypes.windll.user32.MessageBoxW(None, msg, "Giz Livre", 0x24) == 6   # Sim/Não
    except Exception:
        return False


# ---------------- atualização pelo próprio programa ----------------
# Só quando o professor clica: consulta a última versão publicada no GitHub, compara com a instalada e, se ele pedir,
# baixa o instalador completo da página de releases, confere o SHA-256 com o SHA256SUMS.txt da mesma versão e roda o
# instalador por cima (os quadros ficam em Documentos e não são tocados). Endereços fora do GitHub são recusados.
RELEASES_API = "https://api.github.com/repos/HeraldoAntunes/giz-livre/releases/latest"
HOSTS_ATUALIZACAO = {"api.github.com", "github.com", "objects.githubusercontent.com",
                     "release-assets.githubusercontent.com"}
TRAVA_ATUALIZACAO = threading.Lock()
# F8 (01/12/2026): o andamento da atualização, para a barra do Sobre (GET /api/atualizacao/progresso). Só números e a
# etapa; o Cancelar (POST /api/atualizacao/cancelar) vale até o instalador começar.
ATUALIZACAO = {"etapa": "parado"}
CANCELAR_ATUALIZACAO = threading.Event()
# a janela de progresso do instalador (janela/src/instalando.rs): o Sobre só fecha a lousa quando ela está na tela
CLASSE_JANELA_INSTALADOR = "GizLivreInstalacao"


class AtualizacaoCancelada(Exception):
    pass


def andamento_atualizacao(etapa: str, **extra) -> None:
    ATUALIZACAO.clear()
    ATUALIZACAO.update({"etapa": etapa, **extra})


def versao_tupla(v: str):
    m = re.fullmatch(r"v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})", str(v or "").strip())
    return tuple(int(x) for x in m.groups()) if m else None


def endereco_permitido(url: str) -> bool:
    p = urllib.parse.urlsplit(str(url or ""))
    return p.scheme == "https" and p.hostname in HOSTS_ATUALIZACAO and not p.username and p.port in (None, 443)


def baixar_https(url: str, limite: int, timeout: int = 30, aceita: str = "application/octet-stream",
                 progresso=None, cancelado=None) -> bytes:
    """Baixa em blocos de 256 KB: `progresso(baixados, total)` a cada bloco (total None se o GitHub não disser o
    tamanho) e `cancelado()` consultado entre os blocos (F8)."""
    import urllib.request

    class SoGitHub(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, novo):
            if not endereco_permitido(novo):
                raise ValueError("o download foi desviado para um endereço fora do GitHub; nada foi baixado")
            return super().redirect_request(req, fp, code, msg, headers, novo)

    if not endereco_permitido(url):
        raise ValueError("endereço fora do GitHub recusado")
    pedido = urllib.request.Request(url, headers={"User-Agent": f"GizLivre/{VERSAO}", "Accept": aceita})
    with urllib.request.build_opener(SoGitHub).open(pedido, timeout=timeout) as r:
        try:
            total = int(r.headers.get("Content-Length") or 0) or None
        except (TypeError, ValueError):
            total = None
        if total and total > limite:
            raise ValueError("arquivo maior que o esperado; nada foi baixado")
        partes, n = [], 0
        while True:
            if cancelado and cancelado():
                raise AtualizacaoCancelada()
            bloco = r.read(256 * 1024)
            if not bloco:
                break
            n += len(bloco)
            if n > limite:
                raise ValueError("arquivo maior que o esperado; nada foi baixado")
            partes.append(bloco)
            if progresso:
                progresso(n, total)
    return b"".join(partes)


def pode_instalar_sozinho() -> bool:
    # a versão instalada se atualiza sozinha; a portátil e a do código-fonte só mostram a página de downloads
    # janela própria (P60): o Instalar-GizLivre-<versão>.exe é o próprio GizLivre.exe com o programa dentro, e aceita
    # as mesmas opções do instalador do Inno (/SILENT /reabrir=1 /LOG=...)
    return sys.platform == "win32" and INSTALADO and not (RAIZ / "portatil.txt").exists()


def notas_da_release(corpo) -> str:
    """Só o "O que mudou": o topo das notas traz a tabela de download, que é para a página do GitHub, não para o Sobre."""
    texto = str(corpo or "")
    marca = re.search(r"^## O que mudou\s*$", texto, re.M)
    return texto[marca.end():].strip() if marca else texto


def info_atualizacao(release: dict | None = None) -> dict:
    if release is None:
        release = json.loads(baixar_https(RELEASES_API, 2_000_000, 15, "application/vnd.github+json").decode("utf-8"))
    ultima = str(release.get("tag_name") or "").lstrip("v")
    va, vu = versao_tupla(VERSAO), versao_tupla(ultima)
    if not vu:
        raise ValueError("o GitHub respondeu sem um número de versão reconhecível")
    anexos = {a.get("name"): a.get("browser_download_url") for a in release.get("assets") or [] if isinstance(a, dict)}
    # janela própria (P60): a versão nova vem no zip de instalação (o exe com o programa dentro levava alerta no
    # VirusTotal); a 1.x do PyInstaller continua procurando o .exe e, sem ele, mostra a página de downloads
    nome = f"Instalar-GizLivre-{ultima}.exe"
    if JANELA_PROPRIA and f"Instalar-GizLivre-{ultima}.zip" in anexos:
        nome = f"Instalar-GizLivre-{ultima}.zip"
    pagina = release.get("html_url") if str(release.get("html_url") or "").startswith("https://github.com/") \
        else "https://github.com/HeraldoAntunes/giz-livre/releases/latest"
    nova = vu > va
    return {"atual": VERSAO, "ultima": ultima, "nova": nova, "mais_nova_aqui": va > vu,
            "notas": notas_da_release(release.get("body"))[:4000], "pagina": pagina,
            "pode_instalar": bool(nova and pode_instalar_sozinho() and endereco_permitido(anexos.get(nome))
                                  and endereco_permitido(anexos.get("SHA256SUMS.txt"))),
            "_instalador": (nome, anexos.get(nome)), "_somas": anexos.get("SHA256SUMS.txt")}


def soma_esperada(somas: str, nome: str) -> str:
    for linha in somas.splitlines():
        partes = linha.split()
        if len(partes) == 2 and partes[1].lstrip("*") == nome and re.fullmatch(r"[0-9a-fA-F]{64}", partes[0]):
            return partes[0].lower()
    raise ValueError("o SHA256SUMS.txt da versão não traz o instalador; nada foi instalado")


def instalar_atualizacao(andamento=None, cancelado=None) -> dict:
    """Baixa, confere, prepara e roda o instalador da versão nova. `andamento(etapa, **números)` recebe cada passo (a
    barra do Sobre, F8); `cancelado()` para tudo antes de o instalador começar (AtualizacaoCancelada), sem deixar
    nada para trás."""
    andamento = andamento or (lambda etapa, **_: None)
    cancelado = cancelado or (lambda: False)
    andamento("procurando")
    info = info_atualizacao()
    if not info["pode_instalar"]:
        raise ValueError("esta cópia do Giz Livre não se atualiza sozinha; use a página de downloads")
    nome, url = info["_instalador"]
    versao = info["ultima"]
    esperado = soma_esperada(baixar_https(info["_somas"], 100_000).decode("utf-8", "replace"), nome)
    andamento("baixando", versao=versao, feito=0, total=None)
    dados = baixar_https(url, 200_000_000, 180, progresso=lambda n, total: andamento("baixando", versao=versao, feito=n, total=total),
                         cancelado=cancelado)
    andamento("conferindo", versao=versao)
    if hashlib.sha256(dados).hexdigest() != esperado:
        raise ValueError("o arquivo baixado não confere com o SHA-256 publicado; nada foi instalado")
    if cancelado():
        raise AtualizacaoCancelada()
    pasta = Path(tempfile.mkdtemp(prefix="gizlivre-atualizacao-"))
    try:
        if nome.endswith(".zip"):
            andamento("preparando", versao=versao, feito=0, total=None)
            exe = extrair_instalador(dados, pasta, progresso=lambda n, total: andamento("preparando", versao=versao, feito=n, total=total),
                                     cancelado=cancelado)
        else:
            exe = pasta / nome
            exe.write_bytes(dados)
        if cancelado():
            raise AtualizacaoCancelada()
    except BaseException:
        shutil.rmtree(pasta, ignore_errors=True)   # cancelado ou falhou: nada fica na %TEMP%
        raise
    # registro do instalador ao lado da pasta dos quadros (Documentos\Giz Livre): se a instalação não terminar, fica o
    # rastro do que aconteceu (no notebook do professor, em 22/10/2026, ela parou em "Instalando" sem deixar pista)
    log = DADOS.parent / "atualizacao.log"
    try:
        log.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        log = pasta / "atualizacao.log"
    # /reabrir=1: o instalador abre o Giz Livre de novo no fim (seção [Code] do lousa.iss)
    # /FORCECLOSEAPPLICATIONS: este programa ainda está aberto quando o instalador começa; sem isso, o modo silencioso
    # cancela a instalação ao não conseguir fechá-lo
    andamento("abrindo", versao=versao)
    # /SILENT: desde a 1.22 (F8), o instalador mostra a janela de progresso dele (o /VERYSILENT seria sem janela)
    proc = subprocess.Popen([str(exe), "/SILENT", "/CURRENTUSER", "/NORESTART", "/SUPPRESSMSGBOXES", "/FORCECLOSEAPPLICATIONS",
                             "/reabrir=1", f"/LOG={log}"],
                            creationflags=getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
                            close_fds=True)
    # a lousa só fecha quando a janela do instalador já está na tela: entre uma e outra não fica instante vazio
    janela = esperar_janela_do_instalador(proc)
    return {"ok": True, "versao": versao, "log": str(log), "janela": janela}


def esperar_janela_do_instalador(proc, espera_s: float = 10.0) -> bool:
    """Espera a janela de progresso do instalador (classe GizLivreInstalacao) aparecer. Devolve False se ela não veio
    no prazo, ou se o instalador saiu antes (aí o Sobre segue como antes do F8)."""
    if sys.platform != "win32":
        return False
    import ctypes
    achar = ctypes.windll.user32.FindWindowW
    fim = time.monotonic() + espera_s
    while time.monotonic() < fim:
        if achar(CLASSE_JANELA_INSTALADOR, None):
            return True
        try:
            if proc.poll() is not None:
                return False
        except Exception:
            return False
        time.sleep(0.05)
    return False


def extrair_instalador(dados: bytes, pasta: Path, progresso=None, cancelado=None) -> Path:
    """Abre o zip de instalação (já conferido pelo SHA-256) em `pasta` e devolve o GizLivre.exe da pasta de dentro.
    Recusa caminho que sai da pasta e zip grande demais. `progresso(bytes, total)` a cada arquivo (F8)."""
    import io
    raiz = pasta.resolve()
    raiz.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(dados)) as z:
        infos = z.infolist()
        if len(infos) > 20000 or sum(i.file_size for i in infos) > 600 * MB:
            raise ValueError("o zip da versão nova é grande demais; nada foi instalado")
        for i in infos:
            alvo = (raiz / i.filename).resolve()
            if alvo != raiz and raiz not in alvo.parents:
                raise ValueError("o zip da versão nova tem um caminho inválido; nada foi instalado")
        total, feito = sum(i.file_size for i in infos), 0
        for i in infos:
            if cancelado and cancelado():
                raise AtualizacaoCancelada()
            z.extract(i, raiz)
            feito += i.file_size
            if progresso:
                progresso(feito, total)
    exes = sorted(raiz.glob("*/GizLivre.exe")) or sorted(raiz.glob("GizLivre.exe"))
    if not exes:
        raise ValueError("o zip da versão nova não traz o GizLivre.exe; nada foi instalado")
    return exes[0]


def resposta_publica(info: dict) -> dict:
    return {k: v for k, v in info.items() if not k.startswith("_")}


# ---- ajustes da página guardados também no programa ----
# Canetas, barras, pastas vazias, áreas das formas etc. ficam no localStorage do navegador. Uma cópia fica aqui, em
# preferencias.json ao lado da pasta dos quadros: trocar de navegador ou de perfil (ver PERFIL_PROPRIO) não perde nada.
PREFS_MAX = 48 * 1024
TRAVA_PREFS = threading.Lock()


def arquivo_prefs() -> Path:
    return DADOS.parent / "preferencias.json"


def ler_prefs() -> dict:
    try:
        d = json.loads(arquivo_prefs().read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def guardar_prefs(prefs) -> bool:
    """Grava os ajustes (só chaves 'lousa.*' com texto) se mudaram. Devolve True se gravou."""
    if not isinstance(prefs, dict) or not prefs:
        return False
    limpo = {k: v for k, v in prefs.items() if isinstance(k, str) and k.startswith("lousa.") and len(k) <= 300
             and isinstance(v, str)}
    dados = json.dumps(limpo, ensure_ascii=False, sort_keys=True).encode("utf-8")
    if not limpo or len(dados) > PREFS_MAX:
        return False
    with TRAVA_PREFS:
        arq = arquivo_prefs()
        try:
            if arq.exists() and arq.read_bytes() == dados:
                return False
            arq.parent.mkdir(parents=True, exist_ok=True)
            gravar_atomico(arq, dados)
            return True
        except OSError as e:
            registrar(e)
            return False


# ---- perfil próprio do navegador ----
# A janela usava o perfil de navegação do professor. Em 28/10/2026 esse perfil do Edge se estragou numa queda de energia
# e o Edge passou a cair a cada abertura (com um perfil novo, não caía): a lousa sumia no meio do uso. O Giz Livre passa
# a abrir num perfil só dele, fora do OneDrive. Só depois que os ajustes da página já têm cópia no programa (senão o
# perfil novo começaria sem eles), ou de vez se o navegador cair.
PERFIL_PROPRIO = False               # forçado depois de uma queda do navegador


def pasta_da_conta() -> Path:
    """Arquivos do programa por conta: %LOCALAPPDATA%\\Giz Livre no Windows; no Linux e no macOS, a pasta de dados do
    usuário ($XDG_DATA_HOME ou ~/.local/share), em giz-livre."""
    if os.name == "nt":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Giz Livre"
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "giz-livre"


def pasta_perfil(navegador: str) -> Path:
    return pasta_da_conta() / f"navegador-{navegador}"


# ---- acesso por conta do Windows (29/10/2026) ----
# A janela abre com uma chave de uso único no endereço (?k=), que a página troca pelo código e por um cookie; outros
# programas da MESMA conta (Giz na Tela, MCP, uma segunda abertura) leem o código no arquivo de conexão, que fica no
# perfil da conta: outra conta do Windows não consegue ler. Nenhuma rota de dados responde sem o código.
CHAVES: dict = {}                    # chave de abertura -> validade
TRAVA_CHAVES = threading.Lock()
DADOS_ESCOLHIDOS = False             # --dados na linha de comando (testes): o arquivo de conexão vai junto dos dados


def nova_chave(validade_s: float = 180) -> str:
    k = secrets.token_urlsafe(24)
    with TRAVA_CHAVES:
        agora = time.time()
        for velha in [c for c, t in CHAVES.items() if t < agora]:
            CHAVES.pop(velha, None)
        CHAVES[k] = agora + validade_s
    return k


def usar_chave(k: str) -> bool:
    with TRAVA_CHAVES:
        t = CHAVES.pop(k, None)
    return bool(t and t >= time.time())


def arquivo_conexao() -> Path:
    """Onde ficam porta e código desta conta: %LOCALAPPDATA%\\Giz Livre\\conexao.json (não viaja com perfil móvel);
    com --dados, <dados>\\.agente\\conexao.json."""
    if DADOS_ESCOLHIDOS:
        return DADOS / ".agente" / "conexao.json"
    return pasta_da_conta() / "conexao.json"


def gravar_conexao() -> None:
    try:
        arq = arquivo_conexao()
        arq.parent.mkdir(parents=True, exist_ok=True)
        gravar_atomico(arq, json.dumps({"porta": PORTA, "token": TOKEN, "pid": os.getpid(), "versao": VERSAO}).encode("utf-8"))
    except OSError as e:
        registrar(e)


def apagar_conexao() -> None:
    try:
        arq = arquivo_conexao()
        if json.loads(arq.read_text(encoding="utf-8")).get("pid") == os.getpid():
            arq.unlink()
    except (OSError, ValueError):
        pass


def ler_conexao():
    try:
        d = json.loads(arquivo_conexao().read_text(encoding="utf-8"))
        return d if isinstance(d, dict) and isinstance(d.get("porta"), int) and isinstance(d.get("token"), str) else None
    except (OSError, ValueError):
        return None


def info_com_codigo(porta: int, token: str):
    """/api/info completo de um Giz Livre desta conta (o código confere); None se não for desta conta."""
    import urllib.request
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{porta}/api/info", headers={"Host": f"127.0.0.1:{porta}", "X-Lousa": token})
        with urllib.request.urlopen(req, timeout=1) as r:
            d = json.loads(r.read().decode("utf-8"))
        return d if isinstance(d, dict) and "dados" in d else None
    except Exception:
        return None


NAVEGADOR = None                     # "edge", "chrome" ou "outro": quem mostra a janela do Giz Livre
NAVEGADOR_PERFIL = None              # pasta do perfil próprio em uso (None: perfil do usuário)


def abrir_janela(url: str, evitar=(), proprio=None) -> None:
    """Abre o programa numa janela própria (modo app) do Edge/Chrome/Chromium; senão, no navegador padrão.
    `evitar`: navegadores a pular (o que acabou de cair), se houver outro. `proprio`: usar o perfil só do Giz Livre
    (padrão: no Windows, se já houver cópia dos ajustes ou se o navegador já caiu)."""
    global NAVEGADOR, NAVEGADOR_PERFIL
    if JANELA_PROPRIA:
        # a janela é do GizLivre.exe: abri-lo de novo pede a ele outra janela (ele só deixa uma cópia aberta)
        try:
            subprocess.Popen([str(RAIZ / "GizLivre.exe"), "--nova-janela"], close_fds=True)
        except OSError as e:
            registrar(e)
        return
    url = url.split("?")[0].rstrip("/") + "/?k=" + nova_chave()   # chave de uso único: a página troca pelo código
    if proprio is None:
        proprio = WINDOWS and (PERFIL_PROPRIO or arquivo_prefs().exists())
    if WINDOWS:
        candidatos = [
            ("edge", os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe")),
            ("edge", os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe")),
            ("chrome", os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe")),
            ("chrome", os.path.expandvars(r"%LocalAppData%\Google\Chrome\Application\chrome.exe")),
        ]
    elif MAC:
        candidatos = [("outro", f"/Applications/{a}.app/Contents/MacOS/{a}") for a in
                      ("Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser")]
    else:
        candidatos = [("outro", shutil.which(n) or "") for n in
                      ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser")]
    existentes = [(n, exe) for n, exe in candidatos if exe and os.path.exists(exe)]
    if any(n not in evitar for n, _ in existentes):
        existentes = [(n, exe) for n, exe in existentes if n not in evitar]
    for nome, exe in existentes:
        perfil = pasta_perfil(nome) if proprio and nome in ("edge", "chrome") else None
        extra = [f"--user-data-dir={perfil}", "--no-first-run", "--no-default-browser-check"] if perfil else []
        try:
            subprocess.Popen([exe, f"--app={url}", "--start-maximized", *extra],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            NAVEGADOR, NAVEGADOR_PERFIL = nome, perfil
            return
        except OSError:
            continue
    NAVEGADOR, NAVEGADOR_PERFIL = "outro", None
    webbrowser.open(url)


# ---- o navegador caiu: reabrir a janela ----
# Em 28/10/2026, depois de uma queda de energia, o Edge do professor passou a cair a cada um ou dois minutos (26
# relatórios de falha numa noite) e a janela do Giz Livre sumia com o programa ainda aberto. Quando as janelas param de
# dar sinal E o navegador que mostra o Giz Livre deixou um relatório de falha novo, foi queda, não o professor fechando:
# o programa reabre a janela, de preferência em outro navegador. Fechar a janela de propósito não deixa relatório de
# falha, então continua encerrando o programa como antes.
PASTAS_FALHA = {"edge": r"%LOCALAPPDATA%\Microsoft\Edge\User Data\Crashpad\reports",
                "chrome": r"%LOCALAPPDATA%\Google\Chrome\User Data\Crashpad\reports"}


def ultima_falha(navegador: str) -> float:
    """Hora do relatório de falha mais recente do navegador (0 se não houver), no perfil que mostra o Giz Livre."""
    if NAVEGADOR_PERFIL and navegador == NAVEGADOR:
        pasta = Path(NAVEGADOR_PERFIL) / "Crashpad" / "reports"
    elif navegador in PASTAS_FALHA:
        pasta = Path(os.path.expandvars(PASTAS_FALHA[navegador]))
    else:
        return 0.0
    try:
        return max((a.stat().st_mtime for a in pasta.iterdir()), default=0.0)
    except OSError:
        return 0.0


AVISO_JANELA = ""                    # recado para a próxima janela que abrir (entregue uma vez só)


def aviso_instalacao_para_todos(ler=None) -> str:
    """Atualizou pela janela própria (só da conta) e há uma 1.x do Inno instalada para todos os usuários (Arquivos de
    Programas): ela continua lá, com atalho próprio. A janela avisa uma vez (auditoria de 29/10/2026)."""
    def do_registro():
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
                            r"\{6F1B6C2E-4D7A-4E2B-9B8D-3A5C1E7F0A21}_is1") as k:
            return str(winreg.QueryValueEx(k, "DisplayVersion")[0])
    try:
        v = (ler or do_registro)()
    except OSError:
        return ""
    return (f"Há também o Giz Livre {v} instalado para todos os usuários, em Arquivos de Programas; o atalho dele abre "
            "a versão antiga. Para tirá-lo, use Aplicativos instalados com uma conta de administrador (os quadros ficam).")


def tomar_aviso() -> str:
    global AVISO_JANELA
    msg, AVISO_JANELA = AVISO_JANELA, ""
    return msg


class Reabridor:
    def __init__(self, url: str, max_vezes: int = 6, periodo_s: float = 1800, falha=ultima_falha, abrir=None):
        self.url, self.max_vezes, self.periodo_s = url, max_vezes, periodo_s
        self.falha, self.abrir = falha, abrir or abrir_janela
        self.vista, self.vezes = 0.0, []

    def __call__(self, ultimo_sinal: float, agora: float) -> bool:
        nav = NAVEGADOR
        quando = self.falha(nav) if nav else 0.0
        # o relatório tem de ser do intervalo em que as janelas ficaram mudas (com folga de um ping) e ainda não tratado
        if quando <= self.vista or quando < ultimo_sinal - 35:
            return False
        self.vista = quando
        self.vezes = [t for t in self.vezes if agora - t < self.periodo_s]
        if len(self.vezes) >= self.max_vezes:
            diario(f"o navegador ({nav}) caiu de novo; já reabri {self.max_vezes} vezes em {self.periodo_s // 60} min, "
                   "então desta vez não reabro")
            return False
        self.vezes.append(agora)
        global PERFIL_PROPRIO
        if not NAVEGADOR_PERFIL and WINDOWS:   # caiu no perfil do usuário: tenta o mesmo navegador com perfil próprio
            PERFIL_PROPRIO = True
            self.abrir(self.url, proprio=True)
        else:                                  # caiu até no perfil próprio: outro navegador
            self.abrir(self.url, evitar=(nav,), proprio=True)
        global AVISO_JANELA
        AVISO_JANELA = ("O navegador que mostrava o Giz Livre caiu, e o programa reabriu a janela"
                        + (" em outro navegador" if NAVEGADOR != nav else "") + ". O que estava salvo continua aqui.")
        diario(f"o navegador ({nav}) caiu (relatório de falha às {time.strftime('%H:%M:%S', time.localtime(quando))}); "
               f"janela reaberta no {NAVEGADOR}" + (" com perfil próprio" if NAVEGADOR_PERFIL else ""))
        return True


# ---- ícone na barra de tarefas (Windows) ----
# A interface roda numa janela do Edge/Chrome em modo app. Sem isto, ao fixar na barra de tarefas o Windows guarda o
# Edge (ícone e atalho). Aqui marcamos a janela com o AppUserModelID do Giz Livre (o mesmo dos atalhos do instalador)
# e com o comando/ícone para reabrir o programa. Tudo é opcional: se falhar, o programa segue normal.
APP_ID = "GizLivre"
_FMT_AUMID = "{9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}"
_PID_RELAUNCH_CMD, _PID_RELAUNCH_ICON, _PID_RELAUNCH_NOME, _PID_ID = 2, 3, 4, 5


def _caminho_curto(caminho: str) -> str:
    try:
        import ctypes
        buf = ctypes.create_unicode_buffer(520)
        n = ctypes.windll.kernel32.GetShortPathNameW(caminho, buf, 520)
        return buf.value if 0 < n < 520 else caminho
    except Exception:
        return caminho


def comando_relancar() -> tuple[str, str]:
    """(linha de comando, ícone "caminho,0") para reabrir o Giz Livre a partir do pino da barra de tarefas.
    A janela guarda no máximo MAX_PATH caracteres: se passar, encurta os caminhos e, em último caso, larga as opções."""
    extra = [a for a in sys.argv[1:] if a != "--sem-auto-encerrar"]
    if CONGELADO:
        exe = str(Path(sys.executable).resolve())
        base, ico = [exe], exe
    else:
        py = Path(sys.executable).resolve()
        pyw = py.with_name("pythonw.exe")
        exe = str(pyw if pyw.exists() else py)
        icone = RAIZ / "installer" / "lousa.ico"
        base, ico = [exe, str(Path(__file__).resolve())], str(icone if icone.exists() else exe)
    curtos = [_caminho_curto(c) for c in base]
    for partes in ([*base, *extra], [*curtos, *extra], curtos):
        cmd = subprocess.list2cmdline(partes)
        if len(cmd) < 260:
            break
    if len(ico) + 2 >= 260:
        ico = _caminho_curto(ico)
    return cmd, f"{ico},0"


def _com_aumid():
    """Prepara as estruturas ctypes de IPropertyStore (só Windows). Devolve (definir, ler, listar_janelas)."""
    import ctypes
    from ctypes import wintypes

    class GUID(ctypes.Structure):
        _fields_ = [("d1", ctypes.c_ulong), ("d2", ctypes.c_ushort), ("d3", ctypes.c_ushort), ("d4", ctypes.c_ubyte * 8)]

    class PROPERTYKEY(ctypes.Structure):
        _fields_ = [("fmtid", GUID), ("pid", wintypes.DWORD)]

    class _Valor(ctypes.Union):
        _fields_ = [("ptr", ctypes.c_void_p), ("pad", ctypes.c_ulonglong * 2)]

    class PROPVARIANT(ctypes.Structure):
        _fields_ = [("vt", ctypes.c_ushort), ("r1", ctypes.c_ushort), ("r2", ctypes.c_ushort), ("r3", ctypes.c_ushort),
                    ("v", _Valor)]

    VT_EMPTY, VT_LPWSTR = 0, 31
    ole32, shell32, user32 = ctypes.windll.ole32, ctypes.windll.shell32, ctypes.windll.user32

    def guid(texto):
        g = GUID()
        if ole32.CLSIDFromString(ctypes.c_wchar_p(texto), ctypes.byref(g)) != 0:
            raise OSError("GUID inválido")
        return g

    iid_store = guid("{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}")
    fmt = guid(_FMT_AUMID)
    shell32.SHGetPropertyStoreForWindow.argtypes = [wintypes.HWND, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
    shell32.SHGetPropertyStoreForWindow.restype = ctypes.c_long
    PROTO_REL = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)
    PROTO_GET = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))
    PROTO_SET = PROTO_GET
    PROTO_COMMIT = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p)
    ole32.PropVariantClear.argtypes = [ctypes.POINTER(PROPVARIANT)]

    def chave(pid):
        return PROPERTYKEY(fmt, pid)

    def com_store(hwnd, fn):
        store = ctypes.c_void_p()
        if shell32.SHGetPropertyStoreForWindow(hwnd, ctypes.byref(iid_store), ctypes.byref(store)) != 0 or not store:
            raise OSError("sem IPropertyStore")
        vt = ctypes.cast(store, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
        try:
            return fn(store, vt)
        finally:
            PROTO_REL(vt[2])(store)

    def ler(hwnd, pid=_PID_ID) -> str:
        def fn(store, vt):
            pv = PROPVARIANT()
            if PROTO_GET(vt[5])(store, ctypes.byref(chave(pid)), ctypes.byref(pv)) != 0:
                return ""
            try:
                return ctypes.wstring_at(pv.v.ptr) if pv.vt == VT_LPWSTR and pv.v.ptr else ""
            finally:
                ole32.PropVariantClear(ctypes.byref(pv))
        return com_store(hwnd, fn)

    def definir(hwnd, valores: dict) -> None:
        def fn(store, vt):
            definir_valor = PROTO_SET(vt[6])
            erros = []
            for pid, texto in valores.items():   # cada propriedade por si: uma recusada não impede as outras
                buf = ctypes.create_unicode_buffer(texto)
                pv = PROPVARIANT()
                pv.vt = VT_LPWSTR
                pv.v.ptr = ctypes.cast(buf, ctypes.c_void_p).value
                r = definir_valor(store, ctypes.byref(chave(pid)), ctypes.byref(pv))
                if r != 0:
                    erros.append(f"{pid}: {r & 0xFFFFFFFF:#010x}")
            PROTO_COMMIT(vt[7])(store)
            if erros:
                raise OSError("SetValue recusado (" + ", ".join(erros) + ")")
        com_store(hwnd, fn)

    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]

    def janelas_do_programa() -> list:
        """Janelas de nível superior do Edge/Chrome cujo título é o da página do Giz Livre (modo app: só o título)."""
        achadas = []

        def cada(hwnd, _):
            try:
                if not user32.IsWindowVisible(hwnd):
                    return True
                cls = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(hwnd, cls, 64)
                if cls.value != "Chrome_WidgetWin_1":
                    return True
                tit = ctypes.create_unicode_buffer(512)
                user32.GetWindowTextW(hwnd, tit, 512)
                t = tit.value
                if t == "Giz Livre" or t.endswith(" — Giz Livre"):
                    achadas.append(hwnd)
            except Exception:
                pass
            return True

        user32.EnumWindows(WNDENUMPROC(cada), 0)
        return achadas

    return definir, ler, janelas_do_programa


def marcar_janelas_na_barra(parar: threading.Event) -> None:
    """Vigia as janelas do Giz Livre e aplica o AUMID/ícone de relançamento (também reaplica se o Edge trocar)."""
    try:
        if not WINDOWS:
            return
        import ctypes
        ctypes.windll.ole32.CoInitialize(None)
        definir, ler, janelas = _com_aumid()
        cmd, ico = comando_relancar()
        # o ID vem primeiro: sem ele a janela recusa as propriedades de relançamento
        valores = {_PID_ID: APP_ID, _PID_RELAUNCH_CMD: cmd, _PID_RELAUNCH_ICON: ico, _PID_RELAUNCH_NOME: "Giz Livre"}
    except Exception as e:
        registrar(e)
        return
    inicio, falhas = time.time(), 0
    while not parar.is_set() and falhas < 20:
        for hwnd in janelas():
            try:
                if ler(hwnd) != APP_ID:
                    definir(hwnd, valores)
            except Exception as e:
                falhas += 1
                if falhas == 1:
                    registrar(e)
        # logo depois de abrir a janela, olha com frequência; depois, só de vez em quando (janelas novas, troca do Edge)
        parar.wait(0.5 if time.time() - inicio < 30 else 3)


def fechar_janelas_antigas(velhas: list, espera_s: float = 25) -> None:
    """Depois de uma atualização, fecha as janelas da versão antiga assim que a da versão nova aparecer.
    Sem janela nova no prazo, não fecha nada: melhor sobrar uma janela do que ficar sem nenhuma."""
    if not velhas:
        return
    try:
        import ctypes
        janelas = _com_aumid()[2]
        fim = time.time() + espera_s
        while time.time() < fim:
            if [h for h in janelas() if h not in velhas]:
                for h in velhas:
                    ctypes.windll.user32.PostMessageW(h, 0x0010, 0, 0)   # WM_CLOSE: fecha só aquela janela do Edge
                return
            time.sleep(0.5)
    except Exception as e:
        registrar(e)


def fechar_janelas_do_edge(velhas: list) -> None:
    """Janela própria: as janelas do Edge marcadas como Giz Livre são da versão antiga (a nova não usa o Edge)."""
    try:
        import ctypes
        for h in velhas:
            ctypes.windll.user32.PostMessageW(h, 0x0010, 0, 0)   # WM_CLOSE: fecha só aquela janela do Edge
        diario(f"fechadas {len(velhas)} janelas do Edge da versão antiga")
    except Exception as e:
        registrar(e)


def janelas_abertas() -> list:
    try:
        return _com_aumid()[2]() if WINDOWS else []
    except Exception as e:
        registrar(e)
        return []


SO_AGENTE_PARADO_S = int(os.environ.get("GIZ_SO_AGENTE_PARADO_S") or 600)   # D3; o teste usa um prazo curto


def vigiar_inatividade(srv, limite_s: int, passo: float = 15, dormir=time.sleep, relogio=time.time, reabrir=None,
                       mudo_s: float = 100, limite_trabalho_s: int = 12 * 3600) -> None:
    # a página manda /api/ping a cada 30 s (até 60 s com a janela minimizada); sem sinal por `limite_s`, ninguém está
    # com a janela aberta e o servidor se encerra. É a reserva do aviso de janela fechada, que pode não chegar quando a
    # janela fechada é a última do Edge. Se o relógio pular muito entre duas voltas, o computador estava suspenso: a
    # contagem recomeça, para dar tempo de a página acordar e mandar o sinal.
    global ULTIMA_ATIVIDADE
    antes, avisado = relogio(), False
    while True:
        dormir(passo)
        agora = relogio()
        if agora - antes > passo * 4:
            diario(f"o relógio pulou {int(agora - antes)} s (computador suspenso?): a contagem de inatividade recomeçou")
            ULTIMA_ATIVIDADE = agora
        antes = agora
        # janelas mudas há mais de `mudo_s` (o ping vem a cada 30 s, até 60 s minimizada): se foi o navegador que caiu,
        # reabre a janela e a contagem recomeça
        if reabrir and agora - CONTATO_JANELA > mudo_s and reabrir(CONTATO_JANELA, agora):
            ULTIMA_ATIVIDADE = agora
            continue
        # o último sinal tinha um quadro aberto ou edição não salva: a janela pode estar congelada (economia de energia)
        # ou ter caído sem que desse para reabrir. O programa espera muito mais, para nada se perder.
        limite = limite_trabalho_s if TRABALHO_NA_TELA else limite_s
        if agora - ULTIMA_ATIVIDADE > limite_s and limite > limite_s and not avisado:
            diario(f"janelas mudas há {int(agora - ULTIMA_ATIVIDADE)} s, mas havia quadro aberto: o programa continua")
            avisado = True
        if agora - ULTIMA_ATIVIDADE <= limite_s:
            avisado = False
        if agora - ULTIMA_ATIVIDADE > limite:
            diario(f"encerrado: {int(agora - ULTIMA_ATIVIDADE)} s sem sinal de nenhuma janela (limite {limite} s)")
            srv.shutdown()
            return


def sair_com_o_pai(srv, pid: int) -> None:
    """Janela própria: o servidor é processo filho do GizLivre.exe. Se a janela sair de qualquer jeito (fechada,
    derrubada, morta pelo Gerenciador de Tarefas), o servidor sai junto e não fica órfão segurando a porta."""
    vivo = None
    if WINDOWS:
        try:
            import ctypes
            k = ctypes.windll.kernel32
            k.OpenProcess.restype = ctypes.c_void_p
            h = k.OpenProcess(0x00100000, False, pid)   # SYNCHRONIZE
            if h:
                k.WaitForSingleObject(ctypes.c_void_p(h), 0xFFFFFFFF)
                vivo = False
        except Exception as e:
            registrar(e)
        if vivo is None:
            return   # no Windows, os.kill(pid, 0) ENCERRA o processo: sem o aviso do sistema, não vigia
    while vivo is None:
        try:
            os.kill(pid, 0)
            time.sleep(2)
        except OSError:
            vivo = False
    diario(f"encerrado: a janela do programa (PID {pid}) saiu")
    srv.shutdown()


def aviso(msg: str) -> None:
    # o executável não tem console: mostra uma janela de aviso
    if INSTALADO:
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, msg, "Giz Livre", 0x30)
            return
        except Exception:
            pass
    print(msg, file=sys.stderr)


def main():
    global DADOS, LIXEIRA, PORTA, AUTO_ENCERRAR, DADOS_ESCOLHIDOS, AVISO_JANELA
    ap = argparse.ArgumentParser()
    ap.add_argument("--porta", type=int, default=8765)
    ap.add_argument("--sem-janela", action="store_true")
    ap.add_argument("--dados", help="pasta dos quadros (padrão: quadros/ ao lado do server.py)")
    ap.add_argument("--sem-auto-encerrar", action="store_true")
    ap.add_argument("--depois-de-atualizar", action="store_true", help="aberto pelo instalador da atualização")
    ap.add_argument("--pai", type=int, help="PID da janela própria (GizLivre.exe): o servidor sai quando ela sair")
    # F6, parte 7 (30/11/2026): aberto escondido pelo conector de IA, só para atender o agente (decisão D3 do professor)
    ap.add_argument("--so-agente", action="store_true",
                    help="sem janela, só para o conector de IA: exige o agente permitido e fecha com 10 min parado")
    args = ap.parse_args()
    if args.dados:
        DADOS = Path(args.dados).resolve()
        LIXEIRA = DADOS / "lixeira"
        DADOS_ESCOLHIDOS = True
    DADOS.mkdir(parents=True, exist_ok=True)
    LIXEIRA.mkdir(exist_ok=True)
    PORTA = args.porta
    if args.so_agente:
        args.sem_janela = True
        if not agente_config():   # o professor não permitiu agentes de IA: não abre
            # sem caixa de mensagem: escondido, nada aparece na tela do professor
            diario("o conector de IA tentou abrir o Giz Livre, mas \"Permitir agentes de IA\" está desligado")
            return 3
    url = f"http://127.0.0.1:{PORTA}/"

    # um Giz Livre desta conta já aberto? (o código do arquivo de conexão confere): só abre outra janela nele
    con = ler_conexao()
    minha = info_com_codigo(con["porta"], con["token"]) if con else None
    if minha is not None and minha.get("dados") == str(DADOS) and args.pai:
        # janela própria: quem responde é um servidor antigo desta conta (a versão de antes, ou um que ficou órfão);
        # a janela nova é quem manda agora: pede para ele sair e assume
        pedir_saida(con["porta"], {"token": con["token"]})
        minha = None
    if minha is not None and minha.get("dados") == str(DADOS):
        if not args.sem_janela:
            try:
                import urllib.request
                urllib.request.urlopen(urllib.request.Request(
                    f"http://127.0.0.1:{con['porta']}/api/abrir-janela", data=b"{}", method="POST",
                    headers={"Host": f"127.0.0.1:{con['porta']}", "X-Lousa": con["token"],
                             "Content-Type": "application/json"}), timeout=3).read()
            except Exception as e:
                registrar(e)
        return
    if minha is not None and con["porta"] == PORTA:
        # outra cópia desta conta (instalada e portátil) na mesma porta: pede para sair e assume
        pedir_saida(PORTA, {"token": con["token"]})
    # porta ocupada por outra conta do Windows, por uma versão antiga ou por outro programa: nunca derruba quem está
    # lá (antes, a segunda conta fechava o Giz Livre da primeira); usa a próxima porta livre
    for p in range(PORTA, PORTA + 10):
        if info_rodando(p) is None:
            PORTA = p
            break
    else:
        aviso(f"As portas {PORTA} a {PORTA + 9} estão ocupadas. Feche algum programa e abra o Giz Livre de novo.")
        return 1
    url = f"http://127.0.0.1:{PORTA}/"

    srv = Servidor(("127.0.0.1", PORTA), Handler)
    threading.Thread(target=coletar_assets_orfaos, daemon=True).start()
    threading.Thread(target=limpar_temporarios, args=(DADOS,), daemon=True).start()
    threading.Thread(target=limpar_pdfs_pendentes, daemon=True).start()
    threading.Thread(target=limpar_miniaturas_soltas, daemon=True).start()
    threading.Thread(target=detectar_reconhecedor, daemon=True).start()
    if sys.stdout:
        print(f"Giz Livre {VERSAO} em {url}  (quadros em {DADOS})")
    if not args.sem_janela:
        # a janela da versão antiga continua aberta depois da atualização: sai quando a nova aparece
        velhas = janelas_abertas() if args.depois_de_atualizar else []
        threading.Timer(0.4, abrir_janela, args=(url,)).start()
        if velhas:
            threading.Thread(target=fechar_janelas_antigas, args=(velhas,), daemon=True).start()
        if WINDOWS:
            threading.Thread(target=marcar_janelas_na_barra, args=(threading.Event(),), daemon=True).start()
    if args.so_agente:   # fecha sozinho depois de 10 min sem pedido nenhum (D3)
        threading.Thread(target=vigiar_inatividade, args=(srv, SO_AGENTE_PARADO_S),
                         kwargs={"limite_trabalho_s": SO_AGENTE_PARADO_S, "passo": min(15, max(1, SO_AGENTE_PARADO_S / 3))},
                         daemon=True).start()
    if not args.sem_auto_encerrar and not args.sem_janela:
        AUTO_ENCERRAR = True
        threading.Thread(target=vigiar_inatividade, args=(srv, 3 * 60),
                         kwargs={"reabrir": Reabridor(url)}, daemon=True).start()
    if args.pai:
        threading.Thread(target=sair_com_o_pai, args=(srv, args.pai), daemon=True).start()
    if JANELA_PROPRIA and args.depois_de_atualizar and WINDOWS:
        # atualização da 1.x (Edge) para a janela própria: as janelas do Edge da versão antiga ficaram abertas, sem
        # servidor; saem quando a janela nova já está na tela
        # (só na pasta de quadros normal: com --dados, que a atualização nunca usa, é teste e as janelas são de outro)
        velhas = janelas_abertas() if not DADOS_ESCOLHIDOS else []
        if velhas:
            threading.Timer(8, fechar_janelas_do_edge, args=(velhas,)).start()
        AVISO_JANELA = aviso_instalacao_para_todos()
    gravar_conexao()
    diario(f"aberto: Giz Livre {VERSAO}, porta {PORTA}" + (" (depois de atualizar)" if args.depois_de_atualizar else "")
           + (" (escondido, para o conector de IA)" if args.so_agente else ""))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    except BaseException as e:
        diario(f"encerrado por erro: {type(e).__name__}: {e}")
        raise
    finally:
        faltam = esperar_gravacoes()
        if faltam:
            diario(f"saindo com {faltam} gravação(ões) ainda em andamento depois de 15 s")
        apagar_conexao()


for _nome in ("do_PUT", "do_POST", "do_DELETE"):
    setattr(Handler, _nome, em_andamento(getattr(Handler, _nome)))


if __name__ == "__main__":
    sys.exit(main())
