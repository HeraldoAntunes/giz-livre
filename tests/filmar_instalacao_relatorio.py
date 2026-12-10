# Giz Livre — © 2026 Heraldo Antunes — Licença MIT (ver LICENSE)
"""Relatório do filme da instalação (tests/filmar_instalacao.ps1, F8).

Para cada cena: a linha do tempo de quais janelas do Giz estavam na tela (pergunta, progresso, abertura, lousa), os
instantes sem nada do Giz entre a primeira janela e a lousa final, e uma folha com as fotos de cada mudança.

Uso: python tests/filmar_instalacao_relatorio.py <pasta das cenas> <saída>
"""
import glob
import os
import re
import sys

from PIL import Image, ImageDraw

CENAS, SAIDA = sys.argv[1], sys.argv[2]
os.makedirs(SAIDA, exist_ok=True)
CORES = {"pergunta": (200, 120, 0), "progresso": (15, 108, 189), "abertura": (16, 124, 16), "lousa": (90, 90, 90)}


def ler(cena):
    linhas = []
    with open(os.path.join(cena, "janelas.csv"), encoding="utf-8") as f:
        next(f)
        for l in f:
            ms, v = l.strip().split(";", 1)
            if v == "clique-ok":
                continue
            linhas.append((int(ms), set() if v == "-" else set(v.split("+"))))
    return linhas


def analisar(linhas):
    """Do aparecer da primeira janela até a lousa final (só a lousa, sem progresso nem abertura por cima): os trechos
    sem nada do Giz na tela."""
    ini = next((t for t, s in linhas if s), None)
    ult_prog = max((t for t, s in linhas if "progresso" in s), default=None)
    fim = None
    if ult_prog is not None:
        fim = next((t for t, s in linhas if t > ult_prog and s == {"lousa"}), None)
    vazios, comeco = [], None
    for i, (t, s) in enumerate(linhas):
        if ini is None or t < ini or (fim is not None and t > fim):
            continue
        if not s and comeco is None:
            comeco = t
        if s and comeco is not None:
            vazios.append((comeco, t - comeco))
            comeco = None
    return ini, ult_prog, fim, vazios


def mudancas(linhas):
    ant, saida = None, []
    for t, s in linhas:
        if s != ant:
            saida.append((t, s))
            ant = s
    return saida


def linha_do_tempo(nome, linhas, arq):
    total = max(t for t, _ in linhas) or 1
    W, H, M = 1200, 40 + 30 * len(CORES), 110
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    d.text((10, 8), f"{nome}: janelas do Giz na tela (0 a {total / 1000:.1f} s)", fill="black")
    for i, (k, cor) in enumerate(CORES.items()):
        y = 34 + 30 * i
        d.text((10, y + 6), k, fill="black")
        for j, (t, s) in enumerate(linhas):
            if k in s:
                t2 = linhas[j + 1][0] if j + 1 < len(linhas) else t + 50
                x1, x2 = M + (W - M - 10) * t / total, M + (W - M - 10) * t2 / total
                d.rectangle([x1, y, max(x2, x1 + 1), y + 20], fill=cor)
    img.save(arq)


def folha(cena, linhas, arq):
    fotos = sorted(glob.glob(os.path.join(cena, "f*.jpg")) + glob.glob(os.path.join(cena, "f*.txt")))
    escolhidas, ant = [], None
    for f in fotos:
        m = re.match(r"f\d+_(\d+)ms_(.+)\.(jpg|txt)$", os.path.basename(f))
        if m and m.group(2) != ant:
            escolhidas.append((int(m.group(1)), m.group(2), f))
            ant = m.group(2)
    if not escolhidas:
        return
    L, A = 360, 230
    cols = 4
    img = Image.new("RGB", (cols * L, ((len(escolhidas) + cols - 1) // cols) * (A + 24)), "white")
    d = ImageDraw.Draw(img)
    for i, (t, rot, f) in enumerate(escolhidas):
        x, y = (i % cols) * L, (i // cols) * (A + 24)
        d.text((x + 6, y + 4), f"{t / 1000:.2f} s  {rot}", fill="black")
        if f.endswith(".jpg"):
            im = Image.open(f)
            im.thumbnail((L - 12, A - 6))
            img.paste(im, (x + 6, y + 22))
        else:
            d.rectangle([x + 6, y + 22, x + L - 6, y + A], outline="red")
            d.text((x + 20, y + 100), "nada do Giz na tela", fill="red")
    img.save(arq)


rel = ["Filme da instalação (F8): janelas do Giz na tela a cada 50 ms", ""]
for cena in sorted(p for p in glob.glob(os.path.join(CENAS, "*")) if os.path.isdir(p)):
    nome = os.path.basename(cena)
    linhas = ler(cena)
    if not linhas:
        rel.append(f"== {nome}: sem registro")
        continue
    ini, ult_prog, fim, vazios = analisar(linhas)
    rel.append(f"== {nome}")
    rel.append(f"  primeira janela do Giz: {ini / 1000:.2f} s" if ini is not None else "  nenhuma janela do Giz apareceu")
    rel.append(f"  janela de progresso vista até: {ult_prog / 1000:.2f} s" if ult_prog is not None else "  a janela de progresso NÃO apareceu")
    rel.append(f"  lousa sozinha na tela (fim da instalação): {fim / 1000:.2f} s" if fim is not None else "  a lousa final NÃO apareceu no tempo do filme")
    if vazios:
        rel.append(f"  INSTANTES SEM NADA DO GIZ: {len(vazios)}, o maior com {max(v for _, v in vazios)} ms")
        for t, v in vazios:
            rel.append(f"    em {t / 1000:.2f} s, {v} ms")
    else:
        rel.append("  instantes sem nada do Giz entre a primeira janela e a lousa: nenhum")
    rel.append("  mudanças:")
    for t, s in mudancas(linhas):
        rel.append(f"    {t / 1000:6.2f} s  {'+'.join(sorted(s)) or '(nada)'}")
    linha_do_tempo(nome, linhas, os.path.join(SAIDA, f"linha-do-tempo-{nome}.png"))
    folha(cena, linhas, os.path.join(SAIDA, f"fotos-{nome}.png"))
    rel.append("")
with open(os.path.join(SAIDA, "relatorio.txt"), "w", encoding="utf-8") as f:
    f.write("\n".join(rel))
print("\n".join(rel))
