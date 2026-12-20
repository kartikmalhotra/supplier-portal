"""Sets the plan (exported from the doc as Markdown) as a plain two-page A4 document."""
import glob
import html
import re
import sys

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import ListFlowable, ListItem, PageBreak, Paragraph, SimpleDocTemplate, Spacer

SOURCE, TARGET, AUTHOR = sys.argv[1], sys.argv[2], sys.argv[3]


def find(pattern):
    hits = sorted(glob.glob(pattern, recursive=True))
    return hits[0] if hits else None


# An ordinary office typeface if one is installed, otherwise the PDF built-ins.
FAMILIES = [
    ("Carlito", "/usr/share/fonts/**/Carlito-Regular.ttf", "/usr/share/fonts/**/Carlito-Bold.ttf"),
    ("Liberation Sans", "/usr/share/fonts/**/LiberationSans-Regular.ttf", "/usr/share/fonts/**/LiberationSans-Bold.ttf"),
]
BODY, BOLD, MONO = "Helvetica", "Helvetica-Bold", "Courier"
for name, regular, bold in FAMILIES:
    r, b = find(regular), find(bold)
    if r and b:
        pdfmetrics.registerFont(TTFont("Body", r))
        pdfmetrics.registerFont(TTFont("Body-Bold", b))
        pdfmetrics.registerFontFamily("Body", normal="Body", bold="Body-Bold", italic="Body", boldItalic="Body-Bold")
        BODY, BOLD = "Body", "Body-Bold"
        print("font:", name)
        break
mono = find("/usr/share/fonts/**/LiberationMono-Regular.ttf")
if mono:
    pdfmetrics.registerFont(TTFont("Mono", mono))
    MONO = "Mono"

INK = colors.HexColor("#1a1a1a")
base = ParagraphStyle("base", fontName=BODY, fontSize=11, leading=15.2, textColor=INK, alignment=TA_LEFT, spaceAfter=6)
title = ParagraphStyle("title", parent=base, fontName=BOLD, fontSize=17, leading=21, spaceAfter=3)
byline = ParagraphStyle("byline", parent=base, textColor=colors.HexColor("#555555"), spaceAfter=10)
heading = ParagraphStyle("heading", parent=base, fontName=BOLD, fontSize=12.5, leading=16, spaceBefore=9, spaceAfter=4, keepWithNext=True)
item = ParagraphStyle("item", parent=base, spaceAfter=1.5)


def inline(text: str) -> str:
    text = html.escape(text, quote=False)
    text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)
    return re.sub(r"`(.+?)`", rf'<font face="{MONO}" size="10">\1</font>', text)


story, bullets, numbers = [], [], []


def flush():
    global bullets, numbers
    for items, kind in ((bullets, "bullet"), (numbers, "1")):
        if items:
            story.append(
                ListFlowable(
                    [ListItem(Paragraph(inline(t), item), leftIndent=18) for t in items],
                    bulletType=kind, start="•" if kind == "bullet" else 1, leftIndent=18, bulletFontName=BODY,
                    bulletFontSize=11, bulletOffsetY=0, **({"bulletFormat": "%s."} if kind == "1" else {}),
                )
            )
            story.append(Spacer(1, 3))
    bullets, numbers = [], []


lines = open(SOURCE, encoding="utf-8").read().splitlines()
seen_title = False
sections = 0
for raw in lines:
    line = raw.strip()
    numbered = re.match(r"^\d+\.\s+(.*)$", line)
    if line.startswith("- "):
        bullets.append(line[2:])
        continue
    if numbered:
        numbers.append(numbered.group(1))
        continue
    flush()
    if not line:
        continue
    if line.startswith("# "):
        story.append(Paragraph(inline(line[2:]), title))
        seen_title = True
    elif line.startswith("## "):
        sections += 1
        if sections == 3:
            # Two sections a page, so that no section is split across the page break.
            story.append(PageBreak())
        story.append(Paragraph(inline(line[3:]), heading))
    elif seen_title and len(story) == 1:
        story.append(Paragraph(inline(line), byline))
    else:
        story.append(Paragraph(inline(line), base))
flush()


def footer(canvas, doc):
    canvas.saveState()
    canvas.setFont(BODY, 9)
    canvas.setFillColor(colors.HexColor("#666666"))
    canvas.drawString(22 * mm, 12 * mm, f"{AUTHOR} · SDE-4 implementation plan")
    canvas.drawRightString(A4[0] - 22 * mm, 12 * mm, f"Page {doc.page} of 2")
    canvas.restoreState()


document = SimpleDocTemplate(
    TARGET, pagesize=A4, leftMargin=22 * mm, rightMargin=22 * mm, topMargin=20 * mm, bottomMargin=20 * mm,
    title="SDE-4 implementation plan: Supplier Portal", author=AUTHOR, subject="Part A: implementation plan",
)
document.build(story, onFirstPage=footer, onLaterPages=footer)
