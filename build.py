#!/usr/bin/env python3
"""Assemble site pages from src/: shared head, nav, footer; inline LobeHub icons."""
import re, pathlib
root = pathlib.Path(__file__).parent
src = root / "src"
part = {n: (src / f"_{n}.html").read_text() for n in ("head", "nav", "footer")}

def icon(name):
    svg = (root / "assets/lobe" / f"{name}.svg").read_text()
    svg = re.sub(r"<title>.*?</title>", "", svg)
    svg = re.sub(r'\s(width|height|style)="[^"]*"', "", svg, count=3)
    return svg.replace("<svg ", '<svg class="lobe" aria-hidden="true" focusable="false" ', 1)

def expand(html, page):
    html = html.replace("{{HEAD}}", part["head"]).replace("{{NAV}}", part["nav"])
    m = re.search(r"<!--CLOSE h=\"(.*?)\" p=\"(.*?)\"-->", html)
    foot = part["footer"]
    if m:
        foot = foot.replace("{{close_h}}", m.group(1)).replace("{{close_p}}", m.group(2))
        html = html.replace(m.group(0), "")
    html = html.replace("{{FOOTER}}", foot)
    cur = "blog" if page.startswith("blog") else page
    html = re.sub(r"\{\{cur:(\w+)\}\}", lambda k: 'aria-current="page"' if k.group(1) == cur and page != "index" else "", html)
    html = re.sub(r"\{\{i:([\w-]+)\}\}", lambda k: icon(k.group(1)), html)
    html = re.sub(r"\{\{m:(\w)\}\}", lambda k: f'<span class="mono-ic" aria-hidden="true">{k.group(1)}</span>', html)
    html = re.sub(r' >', '>', html)
    return html

for f in sorted(src.glob("*.html")):
    if f.name.startswith("_") or f.name.endswith(".old.html"):
        continue
    (root / f.name).write_text(expand(f.read_text(), f.stem))
    print("built", f.name)
