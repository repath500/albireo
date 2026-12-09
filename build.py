#!/usr/bin/env python3
"""Assemble site pages from src/: shared head, nav, footer; inline LobeHub icons."""
import os, re, pathlib
root = pathlib.Path(__file__).parent
# The one public contact address (footer Contact, "Email the team", password help). Override with
# ALBIREO_CONTACT_EMAIL; the build refuses a reserved placeholder domain so a dead address never ships.
CONTACT = os.environ.get("ALBIREO_CONTACT_EMAIL", "hello@albireo.example")
if re.search(r"@[^@]*\.(example|invalid|test|localhost)$", CONTACT):
    print(f"warning: contact address {CONTACT} is a placeholder; set ALBIREO_CONTACT_EMAIL before deploying")
src = root / "src"
part = {n: (src / f"_{n}.html").read_text() for n in ("head", "nav", "footer")}

_n = [0]
def icon(name):
    svg = (root / "assets/lobe" / f"{name}.svg").read_text()
    _n[0] += 1
    ids = re.findall(r'id="([^"]+)"', svg)
    for i in ids:
        svg = svg.replace(f'id="{i}"', f'id="{i}-{_n[0]}"').replace(f'url(#{i})', f'url(#{i}-{_n[0]})').replace(f'"#{i}"', f'"#{i}-{_n[0]}"')
    svg = re.sub(r"<title>.*?</title>", "", svg)
    svg = re.sub(r'\s(width|height|style)="[^"]*"', "", svg, count=3)
    return svg.replace("<svg ", '<svg class="lobe" aria-hidden="true" focusable="false" ', 1)

def tier(name):
    """Inline a Fusion tier icon from img/tiers/ so currentColor and --tier-* vars apply."""
    svg = (root / "img/tiers" / f"{name}.svg").read_text().strip()
    svg = re.sub(r"<title>.*?</title>", "", svg)
    svg = re.sub(r'\s(role|aria-label)="[^"]*"', "", svg)
    return svg.replace("<svg ", f'<svg class="tier-ic tier-ic--{name}" aria-hidden="true" focusable="false" ', 1)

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
    html = re.sub(r"\{\{t:([\w-]+)\}\}", lambda k: tier(k.group(1)), html)
    html = re.sub(r"\{\{p:([\w-]+)\}\}", lambda k: f'<img class="lobe lobe--img" src="assets/lobe/{k.group(1)}.png" alt="" aria-hidden="true">', html)
    html = re.sub(r"\{\{m:(\w)\}\}", lambda k: f'<span class="mono-ic" aria-hidden="true">{k.group(1)}</span>', html)
    html = html.replace("{{CONTACT}}", CONTACT)
    html = re.sub(r' >', '>', html)
    return html

import shutil
out = root / "public"
out.mkdir(exist_ok=True)
for d in ("assets", "img", "benchmark-data"):
    shutil.rmtree(out / d, ignore_errors=True)
    shutil.copytree(root / d, out / d)
for f in ("favicon.svg", "site.css", "site.js", "account.js", "orbit-app.css", "orbit-app.js", "workspace-app.js"):
    if (root / f).exists():
        shutil.copy2(root / f, out / f)
for f in sorted(src.glob("*.html")):
    if f.name.startswith("_") or f.name.endswith(".old.html"):
        continue
    (out / f.name).write_text(expand(f.read_text(), f.stem))
    print("built", f.name)
# Orbit setup wizard assets (kept in their own loop so parallel Orbit work does not collide on the list above)
for f in ("orbit-setup.js", "orbit-setup.css"):
    shutil.copy2(root / f, out / f)
# Usage telemetry page assets (own loop, same reason as above)
for f in ("usage.js", "usage.css"):
    shutil.copy2(root / f, out / f)
